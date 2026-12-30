//! A payment as its own events tell it: `evolvePayment` and `paymentStateToDetailRow`, as far as its
//! buyer reads one.

use crate::Row;
use chase_sets_api_mounts::money;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// A history that no payment has.
#[derive(Debug, Eq, PartialEq)]
pub struct Malformed;

const RECORDED: &str = "payments.payment.creation-recorded.v1";
const CREATED: &str = "payments.payment-created";
/// What is known of a payment and changes nothing that its buyer reads.
pub(crate) const UNSEEN: [&str; 8] = [
    "payments.payment-refund-requested",
    "payments.payment-dispute-evidence-submitted",
    "payments.payment-dispute-evidence-unavailable",
    "payments.payment-fraud-warning-received",
    "payments.payment-fraud-review-opened",
    "payments.payment-fraud-review-closed",
    "payments.payment-liability-shift-recorded",
    "payments.csat-outcome-fact.v1",
];

struct Payment {
    row: Row,
    /// Its creation was recorded before the provider was asked.
    is_recorded_first: bool,
    attached_at: Value,
}

/// None for a stream without events.
pub fn payment<'a>(
    events: impl IntoIterator<Item = (&'a str, &'a Value)>,
) -> Result<Option<Row>, Malformed> {
    let mut events = events.into_iter();
    let Some((kind, data)) = events.next() else {
        return Ok(None);
    };
    let mut payment = match kind {
        RECORDED | CREATED => Payment::begun(kind == RECORDED, data)?,
        _ => return Err(Malformed),
    };
    for (kind, data) in events {
        payment.apply(kind, data)?;
    }
    payment.told().map(Some)
}

impl Payment {
    fn begun(is_recorded_first: bool, data: &Value) -> Result<Self, Malformed> {
        // What the provider says, which is not known yet where the creation is recorded first.
        let said = |field: &str| match is_recorded_first {
            true => Value::Null,
            false => data[field].clone(),
        };
        let (status, processor_status) = match is_recorded_first {
            true => ("provider-pending", "provider-pending".into()),
            false => ("pending-confirmation", data["processorStatus"].clone()),
        };
        let row = json!({
            "payment_id": data["paymentId"],
            "buyer_account_id": data["buyerAccountId"],
            "order_ids": data["orderIds"],
            "order_refund_caps": by_order(given(&data["orderRefundCaps"])?)?,
            "amount": data["amount"],
            "balance_credit_amount": data["balanceCreditAmount"],
            "processor_amount": data["processorAmount"],
            "marketplace_checkout_fee_amount": data["marketplaceCheckoutFeeAmount"],
            "marketplace_checkout_fee_policy_version": data["marketplaceCheckoutFeePolicyVersion"],
            "marketplace_checkout_fee_quote_fingerprint":
                data["marketplaceCheckoutFeeQuoteFingerprint"],
            "payment_method_category": data["paymentMethodCategory"],
            "saved_checkout_instrument_id": data["savedCheckoutInstrumentId"],
            "currency_code": data["currencyCode"],
            "processor_name": data["processorName"],
            "processor_payment_kind": said("processorPaymentKind"),
            "processor_payment_reference": said("processorPaymentReference"),
            "processor_client_secret": said("processorClientSecret"),
            "processor_redirect_url": said("processorRedirectUrl"),
            "processor_status": processor_status,
            "source_context": data["sourceContext"],
            "source_reference_id": data["sourceReferenceId"],
            "status": status,
            "failure_code": null,
            "failure_message": null,
            "created_at": data["createdAt"],
            "updated_at": null,
            "captured_at": null,
            "failed_at": null,
            "cancelled_at": null,
            "refunded_at": null,
            "refunded_amount": "0.00",
            "order_refunded_amounts": [],
            "disputed_at": null,
        });
        let Value::Object(row) = row else {
            return Err(Malformed);
        };
        Ok(Self {
            row,
            is_recorded_first,
            attached_at: Value::Null,
        })
    }

    fn apply(&mut self, kind: &str, data: &Value) -> Result<(), Malformed> {
        match kind {
            // An earlier release told of the creation again once the provider had answered.
            CREATED if self.is_recorded_first && !self.attached_at.is_null() => {}
            "payments.payment.provider-session-attached.v1" => {
                self.awaits(data)?;
                self.set("status", "pending-confirmation");
                self.copy(
                    data,
                    &[
                        ("processor_payment_kind", "processorPaymentKind"),
                        ("processor_payment_reference", "processorPaymentReference"),
                        ("processor_client_secret", "processorClientSecret"),
                        ("processor_redirect_url", "processorRedirectUrl"),
                        ("processor_status", "processorStatus"),
                    ],
                );
                self.attached_at = data["attachedAt"].clone();
            }
            "payments.payment.provider-rejected.v1" => {
                self.awaits(data)?;
                let reference = data["processorPaymentReference"].as_str();
                let is_named = reference.is_some_and(|reference| !reference.is_empty());
                self.set(
                    "processor_payment_kind",
                    is_named.then_some("payment-intent"),
                );
                self.set("status", "failed");
                self.set("processor_status", "creation-rejected");
                self.set("failure_code", REJECTED);
                self.copy(
                    data,
                    &[
                        ("processor_payment_reference", "processorPaymentReference"),
                        ("failed_at", "rejectedAt"),
                    ],
                );
            }
            "payments.payment-authorized" => {
                self.copy(data, &[("processor_status", "processorStatus")]);
            }
            "payments.payment-captured" => {
                self.set("status", "captured");
                self.recovers();
                self.set("failed_at", Value::Null);
                self.copy(
                    data,
                    &[
                        ("processor_status", "processorStatus"),
                        ("captured_at", "capturedAt"),
                    ],
                );
            }
            "payments.payment-failed" => {
                self.set("status", "failed");
                self.copy(
                    data,
                    &[
                        ("processor_status", "processorStatus"),
                        ("failure_code", "failureCode"),
                        ("failure_message", "failureMessage"),
                        ("failed_at", "failedAt"),
                    ],
                );
            }
            "payments.payment-cancelled" => {
                self.set("status", "cancelled");
                self.copy(data, &[("cancelled_at", "cancelledAt")]);
            }
            "payments.payment-refunded" => {
                let is_whole = data["refundedAmount"] == self.row["amount"];
                let status = match is_whole {
                    true => "refunded",
                    false => "partially-refunded",
                };
                self.set("status", status);
                self.recovers();
                let refunded = match &data["refundedOrderAmounts"] {
                    // An older event only tells what this refund added.
                    Value::Null => {
                        let before = given(&self.row["order_refunded_amounts"])?;
                        [before, given(&data["orderRefundAmounts"])?].concat()
                    }
                    refunded => given(refunded)?.to_vec(),
                };
                let refunded = by_order(&refunded)?;
                self.set("order_refunded_amounts", refunded);
                self.copy(
                    data,
                    &[
                        ("processor_status", "processorStatus"),
                        ("refunded_at", "refundedAt"),
                        ("refunded_amount", "refundedAmount"),
                    ],
                );
            }
            "payments.payment-disputed" => {
                self.set("status", "disputed");
                self.copy(
                    data,
                    &[
                        ("processor_status", "processorStatus"),
                        ("failure_code", "disputeStatus"),
                        ("failure_message", "disputeMessage"),
                        ("disputed_at", "disputedAt"),
                    ],
                );
            }
            kind if UNSEEN.contains(&kind) => {}
            _ => return Err(Malformed),
        }
        Ok(())
    }

    /// The provider answers once, and only for this payment.
    fn awaits(&self, data: &Value) -> Result<(), Malformed> {
        let is_awaited = self.row["status"] == "provider-pending";
        let is_this_one = self.row["payment_id"] == data["paymentId"];
        (is_awaited && is_this_one).then_some(()).ok_or(Malformed)
    }

    fn recovers(&mut self) {
        self.set("failure_code", Value::Null);
        self.set("failure_message", Value::Null);
    }

    fn set(&mut self, column: &str, value: impl Into<Value>) {
        self.row.insert(column.to_owned(), value.into());
    }

    fn copy(&mut self, data: &Value, fields: &[(&str, &str)]) {
        for (column, field) in fields {
            self.set(column, data[*field].clone());
        }
    }

    fn told(mut self) -> Result<Row, Malformed> {
        let is_told = |column: &str| {
            self.row[column]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        };
        if !NEEDED.iter().all(|column| is_told(column)) {
            return Err(Malformed);
        }
        let last = [
            "disputed_at",
            "refunded_at",
            "cancelled_at",
            "failed_at",
            "captured_at",
        ];
        let mut times = last.iter().map(|column| &self.row[*column]);
        let time = times.find(|time| !time.is_null()).cloned();
        let time = time.unwrap_or_else(|| match self.attached_at.is_null() {
            true => self.row["created_at"].clone(),
            false => self.attached_at.clone(),
        });
        self.set("updated_at", time);
        Ok(self.row)
    }
}

/// The failure of a payment the provider never took.
pub(crate) const REJECTED: &str = "payment_creation_rejected";

const NEEDED: [&str; 9] = [
    "payment_id",
    "buyer_account_id",
    "amount",
    "processor_amount",
    "marketplace_checkout_fee_amount",
    "currency_code",
    "processor_name",
    "processor_status",
    "created_at",
];

/// The amounts an event has, or none where it has none.
fn given(amounts: &Value) -> Result<&[Value], Malformed> {
    match amounts {
        Value::Null => Ok(&[]),
        Value::Array(amounts) => Ok(amounts),
        _ => Err(Malformed),
    }
}

/// `normalizeOrderMoneyAmounts`: one amount for each order, in the order they are first named.
fn by_order(amounts: &[Value]) -> Result<Value, Malformed> {
    let mut totals: Vec<(&str, i64)> = Vec::new();
    for amount in amounts {
        let order = amount["orderId"].as_str().map(js::trim);
        let order = order.filter(|order| !order.is_empty()).ok_or(Malformed)?;
        let text = amount["amount"].as_str().map(js::trim).ok_or(Malformed)?;
        let cents = money::cents(text).filter(|_| !text.starts_with('-'));
        let cents = cents.ok_or(Malformed)?;
        match totals.iter_mut().find(|(known, _)| *known == order) {
            Some((_, total)) => *total += cents,
            None => totals.push((order, cents)),
        }
    }
    let amounts = totals.into_iter().map(|(order, total)| {
        // More than an amount of money can be is none.
        let total = money::less(total, 0).map_err(|_| Malformed)?;
        Ok(json!({ "orderId": order, "amount": money::amount(total) }))
    });
    amounts.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(minute: u32) -> String {
        format!("2026-12-01T10:{minute:02}:00.000Z")
    }

    fn begun() -> Value {
        json!({
            "paymentId": "pay_1", "buyerAccountId": "acc_1", "orderIds": ["ord_1", "ord_2"],
            "orderRefundCaps": [
                { "orderId": "ord_1", "amount": "10" }, { "orderId": "ord_2", "amount": "5.5" },
            ],
            "amount": "15.50", "balanceCreditAmount": "0.00", "processorAmount": "15.50",
            "marketplaceCheckoutFeeAmount": "0.75", "currencyCode": "usd", "processorName": "stripe",
            "sourceContext": "checkout", "sourceReferenceId": "chk_1", "createdAt": at(0),
        })
    }

    fn created() -> Value {
        let mut data = begun();
        let data_of = data.as_object_mut().unwrap();
        let said = json!({
            "processorPaymentKind": "payment-intent", "processorPaymentReference": "pi_1",
            "processorClientSecret": "secret", "processorRedirectUrl": null,
            "processorStatus": "requires_payment_method",
        });
        data_of.extend(said.as_object().unwrap().clone());
        data
    }

    fn attached() -> Value {
        json!({
            "paymentId": "pay_1", "processorPaymentKind": "payment-intent",
            "processorPaymentReference": "pi_1", "processorClientSecret": "secret",
            "processorRedirectUrl": null, "processorStatus": "requires_action", "attachedAt": at(1),
        })
    }

    fn folded(events: &[(&str, Value)]) -> Result<Row, Malformed> {
        let events = events.iter().map(|(kind, data)| (*kind, data));
        payment(events).map(Option::unwrap)
    }

    /// The columns named, of the payment these events make.
    fn told(events: &[(&str, Value)], columns: &[&str]) -> Value {
        let row = folded(events).unwrap();
        columns.iter().map(|column| row[*column].clone()).collect()
    }

    const ATTACHED: &str = "payments.payment.provider-session-attached.v1";
    const REFUSED: &str = "payments.payment.provider-rejected.v1";
    const STATE: [&str; 5] = [
        "status",
        "processor_status",
        "failure_code",
        "failed_at",
        "updated_at",
    ];

    #[test]
    fn a_payment_begins_with_or_without_the_provider_s_answer() {
        let waiting = [(RECORDED, begun())];
        assert_eq!(
            told(&waiting, &STATE),
            json!(["provider-pending", "provider-pending", null, null, at(0)])
        );
        let answered = [(RECORDED, begun()), (ATTACHED, attached())];
        assert_eq!(
            told(&answered, &STATE),
            json!(["pending-confirmation", "requires_action", null, null, at(1)])
        );
        // The creation told again changes nothing.
        let again = [
            (RECORDED, begun()),
            (ATTACHED, attached()),
            (CREATED, created()),
        ];
        assert_eq!(folded(&again), folded(&answered));
        let row = folded(&[(CREATED, created())]).unwrap();
        assert_eq!(row["status"], "pending-confirmation");
        assert_eq!(row["processor_client_secret"], "secret");
        assert_eq!(
            row["order_refund_caps"],
            json!([{ "orderId": "ord_1", "amount": "10.00" }, { "orderId": "ord_2", "amount": "5.50" }])
        );
        assert_eq!(payment([]), Ok(None));
    }

    #[test]
    fn a_payment_the_provider_never_took_has_failed() {
        for (reference, kind) in [
            (json!(null), json!(null)),
            (json!("pi_1"), json!("payment-intent")),
        ] {
            let rejected = json!({
                "paymentId": "pay_1", "processorPaymentReference": reference, "rejectedAt": at(1),
            });
            let events = [(RECORDED, begun()), (REFUSED, rejected)];
            assert_eq!(
                told(&events, &STATE),
                json!(["failed", "creation-rejected", REJECTED, at(1), at(1)])
            );
            assert_eq!(told(&events, &["processor_payment_kind"]), json!([kind]));
        }
    }

    #[test]
    fn a_payment_ends_as_its_last_event_says() {
        let failed = json!({
            "processorStatus": "requires_payment_method", "failureCode": "card_declined",
            "failureMessage": "Declined.", "failedAt": at(2),
        });
        let captured = json!({ "processorStatus": "succeeded", "capturedAt": at(3) });
        let disputed = json!({
            "processorStatus": "disputed", "disputeStatus": "needs_response",
            "disputeMessage": "Fraudulent.", "disputedAt": at(4),
        });
        let mut events = vec![(CREATED, created())];
        events.push((
            "payments.payment-authorized",
            json!({ "processorStatus": "processing" }),
        ));
        assert_eq!(
            told(&events, &STATE),
            json!(["pending-confirmation", "processing", null, null, at(0)])
        );
        let mut cancelled = events.clone();
        cancelled.push((
            "payments.payment-cancelled",
            json!({ "cancelledAt": at(5) }),
        ));
        assert_eq!(
            told(&cancelled, &STATE),
            json!(["cancelled", "processing", null, null, at(5)])
        );
        events.push(("payments.payment-failed", failed));
        assert_eq!(
            told(&events, &STATE),
            json!([
                "failed",
                "requires_payment_method",
                "card_declined",
                at(2),
                at(2)
            ])
        );
        events.push(("payments.payment-captured", captured));
        assert_eq!(
            told(&events, &STATE),
            json!(["captured", "succeeded", null, null, at(3)])
        );
        events.push(("payments.payment-disputed", disputed));
        for kind in UNSEEN {
            events.push((kind, json!({})));
        }
        assert_eq!(
            told(&events, &STATE),
            json!(["disputed", "disputed", "needs_response", null, at(4)])
        );
    }

    #[test]
    fn a_refund_is_counted_for_each_order() {
        let refund = |amount: &str, total: &str, orders: Value| {
            let mut data = json!({
                "processorStatus": "succeeded", "refundedAt": at(6), "amount": amount,
                "refundedAmount": total,
            });
            let data_of = data.as_object_mut().unwrap();
            data_of.extend(orders.as_object().unwrap().clone());
            ("payments.payment-refunded", data)
        };
        let of = |order: &str, amount: &str| json!({ "orderId": order, "amount": amount });
        let columns = ["status", "refunded_amount", "order_refunded_amounts"];
        let mut events = vec![(CREATED, created())];
        let added = json!({ "orderRefundAmounts": [of(" ord_2", "1.00")] });
        events.push(refund("1.00", "1.00", added));
        let added = json!({ "orderRefundAmounts": [of("ord_1", "2"), of("ord_2", "0.25")] });
        events.push(refund("2.25", "3.25", added));
        assert_eq!(
            told(&events, &columns),
            json!([
                "partially-refunded",
                "3.25",
                [of("ord_2", "1.25"), of("ord_1", "2.00")]
            ])
        );
        let all = json!({ "refundedOrderAmounts": [of("ord_1", "10.00"), of("ord_2", "5.50")] });
        events.push(refund("12.25", "15.50", all));
        assert_eq!(
            told(&events, &columns),
            json!([
                "refunded",
                "15.50",
                [of("ord_1", "10.00"), of("ord_2", "5.50")]
            ])
        );
    }

    #[test]
    fn a_history_no_payment_has_is_not_read() {
        let changed = |field: &str, value: Value| {
            let mut data = created();
            data[field] = value;
            (CREATED, data)
        };
        let of = |amount: &str| json!([{ "orderId": "ord_1", "amount": amount }]);
        let other = |field: &str, value: &str| {
            let mut data = attached();
            data[field] = value.into();
            (ATTACHED, data)
        };
        for events in [
            vec![(ATTACHED, attached())],
            vec![(CREATED, created()), (CREATED, created())],
            vec![(RECORDED, begun()), (CREATED, created())],
            vec![(RECORDED, begun()), (RECORDED, begun())],
            vec![(CREATED, created()), (ATTACHED, attached())],
            vec![(RECORDED, begun()), other("paymentId", "pay_2")],
            vec![(CREATED, created()), ("payments.payment-other", json!({}))],
            vec![changed("amount", json!(""))],
            vec![changed("processorName", json!(null))],
            vec![changed("orderRefundCaps", json!({}))],
            vec![changed("orderRefundCaps", of("-1.00"))],
            vec![changed("orderRefundCaps", of("-0.00"))],
            vec![changed("orderRefundCaps", of("1.001"))],
            vec![changed(
                "orderRefundCaps",
                json!([{ "orderId": " ", "amount": "1.00" }]),
            )],
            vec![changed(
                "orderRefundCaps",
                json!([
                    { "orderId": "ord_1", "amount": "9999999999.99" },
                    { "orderId": "ord_1", "amount": "0.01" },
                ]),
            )],
        ] {
            assert_eq!(folded(&events), Err(Malformed), "{events:?}");
        }
    }
}
