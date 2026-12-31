//! A payout as its own events have it, for whoever asked for it before its page does: `requirePayoutSnapshot` of
//! `payout-primitives.ts` over `evolvePayout`.

use chase_sets_projection_runner::Fact;
use chase_sets_settlement_payout_check_runner::Event;
use chase_sets_settlement_payout_runner::{COMPLETED, FAILED, IN_TRANSIT_RECORDED};
use serde_json::{Value, json};

/// The history itself is read by `Payout::read`, which refuses one that says too little.
#[derive(Clone, Debug, PartialEq)]
pub struct Snapshot {
    pub version: i64,
    page: Value,
}

impl Snapshot {
    /// What a history says that begins with the request.
    pub fn of(history: &[Fact]) -> Self {
        let mut events = history.iter();
        let request = events.next().map_or(&Value::Null, |first| &first.payload);
        let mut snapshot = Self {
            version: 1,
            page: requested(request),
        };
        for event in events {
            snapshot.apply(&event.kind, &event.payload);
        }
        snapshot
    }

    /// The same once these are stored as well.
    pub fn after(&self, events: &[Event]) -> Self {
        let mut after = self.clone();
        for (kind, payload) in events {
            after.apply(kind, payload);
        }
        after
    }

    fn apply(&mut self, kind: &str, of: &Value) {
        self.version += 1;
        let page = &mut self.page;
        // What an event does not name stays as it was.
        for (name, field) in [
            ("provider_transfer_reference", "providerTransferReference"),
            ("provider_payout_reference", "providerPayoutReference"),
            ("provider_status", "providerStatus"),
        ] {
            if !of[field].is_null() {
                page[name] = of[field].clone();
            }
        }
        let (status, name, field) = match kind {
            IN_TRANSIT_RECORDED => ("in-transit", "sent_at", "sentAt"),
            COMPLETED => ("completed", "completed_at", "completedAt"),
            FAILED => ("failed", "failed_at", "failedAt"),
            // Only the names are new.
            _ => return,
        };
        page["status"] = status.into();
        page[name] = of[field].clone();
        for (name, field) in [
            ("provider_failure_code", "providerFailureCode"),
            ("provider_failure_message", "providerFailureMessage"),
        ] {
            page[name] = of[field].clone();
        }
        match kind {
            COMPLETED => page["failed_at"] = Value::Null,
            FAILED => {}
            _ => return,
        }
        page["failure_reason"] = of["failureReason"].clone();
    }

    pub fn status(&self) -> &str {
        self.page["status"].as_str().unwrap_or_default()
    }

    pub fn page(self) -> Value {
        let mut page = self.page;
        let last = ["failed_at", "completed_at", "sent_at", "requested_at"];
        let last = last.into_iter().find(|name| !page[name].is_null());
        page["updated_at"] = last.map_or(Value::Null, |name| page[name].clone());
        page["version"] = self.version.into();
        page
    }
}

/// `settlement.payout.requested`. A request from before there were fees has one amount.
fn requested(of: &Value) -> Value {
    let or = |field: &str, other: &Value| match &of[field] {
        Value::Null => other.clone(),
        own => own.clone(),
    };
    json!({
        "payout_id": of["payoutId"],
        "account_id": of["accountId"],
        "requested_amount": or("requestedAmount", &of["amount"]),
        "fee_amount": or("feeAmount", &json!("0.00")),
        "net_amount": or("netAmount", &of["amount"]),
        "currency_code": of["currencyCode"],
        "destination_reference": of["destinationReference"],
        "note": of["note"],
        "status": "requested",
        "provider_transfer_reference": null,
        "provider_payout_reference": null,
        "provider_status": null,
        "provider_failure_code": null,
        "provider_failure_message": null,
        "requested_at": of["requestedAt"],
        "sent_at": null,
        "completed_at": null,
        "failed_at": null,
        "failure_reason": null,
        "updated_at": null,
        "version": null,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_settlement_payout_runner::PROVIDER_REFERENCES_RECORDED;

    fn asked() -> Snapshot {
        Snapshot {
            version: 1,
            page: requested(&json!({
                "payoutId": "pyo_1",
                "accountId": "acc_1",
                "amount": "10.00",
                "requestedAmount": "10.00",
                "feeAmount": "0.28",
                "netAmount": "9.72",
                "currencyCode": "usd",
                "destinationReference": null,
                "note": "Mine",
                "requestedAt": "one",
            })),
        }
    }

    #[test]
    fn a_new_payout_is_told_whole_and_in_order() {
        assert_eq!(asked().status(), "requested");
        assert_eq!(
            asked().page().to_string(),
            r#"{"payout_id":"pyo_1","account_id":"acc_1","requested_amount":"10.00","fee_amount":"0.28","net_amount":"9.72","currency_code":"usd","destination_reference":null,"note":"Mine","status":"requested","provider_transfer_reference":null,"provider_payout_reference":null,"provider_status":null,"provider_failure_code":null,"provider_failure_message":null,"requested_at":"one","sent_at":null,"completed_at":null,"failed_at":null,"failure_reason":null,"updated_at":"one","version":1}"#
        );
        let old = requested(&json!({ "amount": "4.00" }));
        assert_eq!(old["requested_amount"], "4.00");
        assert_eq!(old["net_amount"], "4.00");
        assert_eq!(old["fee_amount"], "0.00");
    }

    #[test]
    fn what_happens_to_a_payout_is_kept_until_it_is_said_anew() {
        let named = |transfer: Value, payout: Value, status: Value| {
            json!({
                "providerTransferReference": transfer,
                "providerPayoutReference": payout,
                "providerStatus": status,
            })
        };
        let none = || Value::Null;
        let transferred = named(json!("tr_1"), none(), none());
        let mut sent = named(none(), json!("po_1"), json!("pending"));
        sent["sentAt"] = "two".into();
        let shown = asked().after(&[
            (PROVIDER_REFERENCES_RECORDED, transferred),
            (IN_TRANSIT_RECORDED, sent),
        ]);
        assert_eq!((shown.version, shown.status()), (3, "in-transit"));
        let page = shown.clone().page();
        assert_eq!(page["provider_transfer_reference"], "tr_1");
        assert_eq!(page["provider_payout_reference"], "po_1");
        assert_eq!(page["updated_at"], "two");

        let failed = json!({
            "providerStatus": "failed",
            "providerFailureCode": "no_account",
            "providerFailureMessage": "No.",
            "failureReason": "No.",
            "failedAt": "three",
        });
        let failed = shown.after(&[(FAILED, failed)]).page();
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["provider_failure_code"], "no_account");
        assert_eq!(failed["failure_reason"], "No.");
        assert_eq!(failed["updated_at"], "three");

        let paid = json!({ "providerStatus": "paid", "completedAt": "three" });
        let paid = shown.after(&[(COMPLETED, paid)]).page();
        assert_eq!(paid["status"], "completed");
        assert_eq!(paid["provider_status"], "paid");
        assert_eq!(paid["updated_at"], "three");
        assert_eq!(paid["failure_reason"], Value::Null);
    }
}
