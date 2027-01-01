//! The payment that a request to start one finds already there: `findRetry` of `createAccountPayment`. The same request
//! again never starts a second one.

use super::{
    Halt, IN_PROGRESS, REJECTED, Rule,
    asked::{Asked, set_of},
    refused_as,
};
use crate::{
    Row,
    checkout::RECOVERY,
    fold,
    payments::{self, Named, is_followed, recorded},
    text,
};
use chase_sets_api_mounts::{
    Failed, money,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use serde_json::Value;
use std::time::Duration;

/// `getPaymentBySource`
const OF_SOURCE: &str = "\
SELECT payment_id
FROM payments_payment_pages
WHERE source_context = $1
  AND source_reference_id = $2
  AND buyer_account_id = $3";

/// `getActivePaymentByOrderSet`
const OF_ORDERS: &str = "\
WITH requested_order_ids AS (
  SELECT unnest($1::text[]) AS order_id
),
exact_payment_order_sets AS (
  SELECT payment_id
  FROM payments_payment_orders
  GROUP BY payment_id
  HAVING COUNT(*) = (SELECT COUNT(*) FROM requested_order_ids)
     AND COUNT(*) FILTER (WHERE order_id IN (SELECT order_id FROM requested_order_ids)) =
         (SELECT COUNT(*) FROM requested_order_ids)
)
SELECT payment_id
FROM payments_payment_pages
WHERE buyer_account_id = $2
  AND status = ANY($3)
  AND payment_id <> ALL($4)
  AND payment_id IN (SELECT payment_id FROM exact_payment_order_sets)
ORDER BY created_at ASC, payment_id ASC
LIMIT 1";

macro_rules! reservation {
    ($which:literal) => {
        concat!(
            "\
SELECT payment_id, buyer_account_id, order_ids, source_context, source_reference_id
FROM payments_payment_creation_reservations
WHERE ",
            $which,
            "
ORDER BY created_at ASC, payment_id ASC
LIMIT 1"
        )
    };
}

/// `getActivePaymentCreationReservationBySource`, with an ended one whose payment was recorded.
const RESERVED_FOR_SOURCE: &str = reservation!(
    "source_context = $1
  AND source_reference_id = $2
  AND (status = 'active' OR EXISTS (
    SELECT 1 FROM payments_provider_operations AS operation
    WHERE operation.operation_key = 'payment:' || payments_payment_creation_reservations.payment_id || ':create'
      AND operation.creation_protocol = 'record-before-send'
  ))"
);
/// The same without the ended ones.
const HELD_FOR_SOURCE: &str = reservation!(
    "source_context = $1
  AND source_reference_id = $2
  AND status = 'active'"
);
/// `getActivePaymentCreationReservationByOrderSet`
const HELD_FOR_ORDERS: &str = reservation!(
    "buyer_account_id = $1
  AND order_set_key = $2
  AND status = 'active'"
);

/// `activePaymentStatuses`
pub(super) const ACTIVE: [&str; 6] = [
    "provider-pending",
    "pending-confirmation",
    "captured",
    "partially-refunded",
    "refunded",
    "disputed",
];

const CONFLICT: Rule = (
    "active_payment_exists_for_order_set",
    "An active payment already exists for this order set.",
);
const BEING_MADE: Rule = (
    IN_PROGRESS,
    "Payment creation is already in progress. Try again in a moment.",
);

/// How often a payment that is only reserved is looked for again, and how long apart. A request that is being served
/// records it at once.
const LOOKS: usize = 80;
const APART: Duration = Duration::from_millis(25);

/// The payments of one account.
#[derive(Clone, Copy)]
pub(super) struct Finder<'a> {
    pub db: &'a Pool,
    pub account: &'a str,
}

/// What a reserved payment turned out to be.
enum Seen {
    /// Its events do not tell of it yet.
    Nothing,
    /// It is over, and of something else.
    Other,
    Payment(Row),
}

impl Finder<'_> {
    /// The name a checkout's next payment takes (`checkoutPaymentReference`).
    pub async fn reference(&self, session: &str) -> Result<String, Failed> {
        let mut reference = session.to_owned();
        while let Some(Named { id, .. }) =
            payments::named(self.db, self.account, "checkout", &reference).await?
        {
            let payment = recorded(self.db, self.account, &id).await?;
            if !payment.as_ref().is_some_and(is_followed) {
                break;
            }
            reference = format!("{session}:after:{id}");
        }
        Ok(reference)
    }

    /// None when there is none, and a payment may be started.
    pub async fn earlier(&self, asked: &Asked) -> Result<Option<Row>, Halt> {
        if let Some((context, reference)) = asked.source.whole() {
            let of = [
                Bind::Text(context),
                Bind::Text(reference),
                Bind::Text(self.account),
            ];
            if let Some(page) = all(self.db, OF_SOURCE, &of).await?.first() {
                let id = text(page, "payment_id")?;
                let payment = recorded(self.db, self.account, id).await?;
                let payment = payment.ok_or_else(|| refused_as(CONFLICT))?;
                return self.same(asked, payment).map(Some);
            }
        }
        if let Some(payment) = self.of_orders(asked).await? {
            return self.same(asked, payment).map(Some);
        }
        let mut reserved = None;
        if let Some((context, reference)) = asked.source.whole() {
            let of = [Bind::Text(context), Bind::Text(reference)];
            reserved = all(self.db, RESERVED_FOR_SOURCE, &of).await?.pop();
        }
        if reserved.is_none() {
            reserved = self.held_for_orders(asked).await?;
        }
        match reserved {
            Some(reserved) => self.reserved(asked, &reserved).await,
            None => Ok(None),
        }
    }

    /// The page may be behind the events, so one that has ended does not hide another.
    async fn of_orders(&self, asked: &Asked) -> Result<Option<Row>, Halt> {
        let orders: Vec<&str> = asked.orders.iter().map(String::as_str).collect();
        let mut ended: Vec<String> = Vec::new();
        loop {
            let ended_now: Vec<&str> = ended.iter().map(String::as_str).collect();
            let of = [
                Bind::Texts(&orders),
                Bind::Text(self.account),
                Bind::Texts(&ACTIVE),
                Bind::Texts(&ended_now),
            ];
            let found = all(self.db, OF_ORDERS, &of).await?;
            let Some(page) = found.first() else {
                return Ok(None);
            };
            let id = text(page, "payment_id")?;
            let payment = recorded(self.db, self.account, id).await?;
            // The incumbent takes one that its events do not know for one that has ended as well.
            if let Some(payment) = payment.filter(|payment| is_eligible(asked, payment)) {
                return Ok(Some(payment));
            }
            ended.push(id.to_owned());
        }
    }

    async fn held_for_orders(&self, asked: &Asked) -> Result<Option<Row>, Failed> {
        let set = asked.set();
        let of = [Bind::Text(self.account), Bind::Text(&set)];
        Ok(all(self.db, HELD_FOR_ORDERS, &of).await?.pop())
    }

    /// The reservation that kept a new one from being made.
    pub async fn in_the_way(&self, asked: &Asked) -> Result<Row, Halt> {
        if let Some((context, reference)) = asked.source.whole() {
            let of = [Bind::Text(context), Bind::Text(reference)];
            if let Some(held) = all(self.db, HELD_FOR_SOURCE, &of).await?.pop() {
                return Ok(held);
            }
        }
        let held = self.held_for_orders(asked).await?;
        held.ok_or_else(|| {
            Halt::Failed("nothing explains why a payment could not be reserved".into())
        })
    }

    /// The payment of a reservation (`retryReservation`). None when it is over and of something else.
    pub async fn reserved(&self, asked: &Asked, reserved: &Row) -> Result<Option<Row>, Halt> {
        self.expect_own(asked, reserved)?;
        let id = text(reserved, "payment_id")?;
        // Whoever sends a new card is told at once that nobody knows, and never sends it again.
        let looks = if asked.token.is_some() { 1 } else { LOOKS };
        for look in 0..looks {
            if look > 0 {
                tokio::time::sleep(APART).await;
            }
            match self.seen(asked, id).await? {
                Seen::Payment(payment) => return self.same(asked, payment).map(Some),
                Seen::Other => return Ok(None),
                Seen::Nothing => {}
            }
        }
        Err(match asked.token {
            Some(_) => super::unknown(true),
            None => {
                tokio::time::sleep(APART).await;
                refused_as(BEING_MADE)
            }
        })
    }

    pub fn being_made() -> Halt {
        refused_as(BEING_MADE)
    }

    async fn seen(&self, asked: &Asked, id: &str) -> Result<Seen, Failed> {
        Ok(match recorded(self.db, self.account, id).await? {
            None => Seen::Nothing,
            Some(payment) if is_eligible(asked, &payment) => Seen::Payment(payment),
            Some(_) => Seen::Other,
        })
    }

    /// `assertRetryTarget`
    fn expect_own(&self, asked: &Asked, found: &Row) -> Result<(), Halt> {
        let told = |column: &str| found.get(column).unwrap_or(&Value::Null);
        let orders = told("order_ids").as_array().ok_or_else(unread)?;
        let is_own = asked
            .source
            .is_met_by([told("source_context"), told("source_reference_id")])
            && told("buyer_account_id") == self.account
            && set_of(orders.iter().filter_map(Value::as_str)) == asked.set();
        is_own.then_some(()).ok_or_else(|| refused_as(CONFLICT))
    }

    /// `checkRetryIntent`: the payment, where it is the one that is asked for and its creation was not in vain.
    fn same(&self, asked: &Asked, payment: Row) -> Result<Row, Halt> {
        self.expect_own(asked, &payment)?;
        let told = |column: &str| payment.get(column).unwrap_or(&Value::Null);
        let is = |column: &str, own: Option<&str>| told(column).as_str() == own;
        let used = told("balance_credit_amount").as_str().map(money::cents);
        let used = used.unwrap_or(Some(0)).ok_or_else(unread)?;
        let is_same = is("currency_code", Some(&asked.currency))
            && is("payment_method_category", Some(asked.method))
            && is("saved_checkout_instrument_id", asked.saved.as_deref())
            && is(
                "marketplace_checkout_fee_quote_fingerprint",
                asked.fingerprint.as_deref(),
            )
            && asked.credit >= used;
        if !is_same {
            return Err(refused_as(CONFLICT));
        }
        if told("status") == "provider-pending" {
            return Err(super::unknown(asked.token.is_some()));
        }
        if told("failure_code") == fold::REJECTED {
            return Err(refused_as(REJECTED));
        }
        Ok(payment)
    }

    /// How a payment that is tried again is named, and whether that payment is there: `findCheckoutRecovery`.
    pub async fn next(&self, first: &str) -> Result<(String, bool), Failed> {
        let mut reference = first.to_owned();
        loop {
            let named = payments::named(self.db, self.account, RECOVERY, &reference).await?;
            let payment = match &named {
                Some(named) => recorded(self.db, self.account, &named.id).await?,
                None => None,
            };
            let Some(payment) = payment else {
                return Ok((reference, false));
            };
            if !matches!(text(&payment, "status")?, "failed" | "cancelled") {
                return Ok((reference, true));
            }
            reference = format!("{first}:after:{}", text(&payment, "payment_id")?);
        }
    }
}

/// `eligibleRetry`: it still counts for its orders, or it was started for the very same.
fn is_eligible(asked: &Asked, payment: &Row) -> bool {
    let told = |column: &str| payment.get(column).unwrap_or(&Value::Null);
    let is_active = told("status")
        .as_str()
        .is_some_and(|it| ACTIVE.contains(&it));
    let names = [told("source_context"), told("source_reference_id")];
    is_active || asked.source.whole().is_some() && asked.source.is_met_by(names)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::starts::{asked::Source, refused_as, unknown};
    use chase_sets_event_store::Limits;
    use serde_json::json;

    fn asked() -> Asked {
        let body = json!({
            "orderIds": ["ord_1", "ord_2"], "sourceContext": "checkout", "sourceReferenceId": "chk_1",
            "marketplaceCheckoutFeeQuoteFingerprint": "a",
        });
        Asked::of(&body, false, true).ok().unwrap()
    }

    fn payment(change: Value) -> Row {
        let mut row = json!({
            "payment_id": "pay_1", "buyer_account_id": "acc_1", "order_ids": ["ord_2", "ord_1"],
            "source_context": "checkout", "source_reference_id": "chk_1", "status": "pending-confirmation",
            "currency_code": "usd", "payment_method_category": "card", "saved_checkout_instrument_id": null,
            "marketplace_checkout_fee_quote_fingerprint": "a", "balance_credit_amount": "0.00",
            "failure_code": null,
        });
        row.as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        row.as_object().unwrap().clone()
    }

    #[test]
    fn only_the_same_request_gets_the_payment_that_is_there() {
        let limits = Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(1),
            idle_transaction: None,
        };
        let db = Pool::new("postgres://nobody@127.0.0.1:1/none", limits);
        let finder = Finder {
            db: &db,
            account: "acc_1",
        };
        let same = |change: Value| finder.same(&asked(), payment(change)).err();
        assert_eq!(same(json!({})), None);
        assert_eq!(
            same(json!({ "status": "failed", "failure_code": "card_declined" })),
            None
        );
        for (column, value) in [
            ("buyer_account_id", json!("acc_2")),
            ("order_ids", json!(["ord_1"])),
            ("source_reference_id", json!("chk_2")),
            ("currency_code", json!("eur")),
            ("payment_method_category", json!("bank-account")),
            ("saved_checkout_instrument_id", json!("sci_1")),
            ("marketplace_checkout_fee_quote_fingerprint", json!(null)),
            ("balance_credit_amount", json!("0.01")),
        ] {
            assert_eq!(
                same(json!({ column: value })),
                Some(refused_as(CONFLICT)),
                "{column}"
            );
        }
        assert_eq!(
            same(json!({ "status": "provider-pending" })),
            Some(unknown(false))
        );
        let rejected = json!({ "status": "failed", "failure_code": fold::REJECTED });
        assert_eq!(same(rejected), Some(refused_as(REJECTED)));
    }

    #[test]
    fn one_that_is_over_only_counts_for_what_it_was_started_for() {
        let is = |asked: &Asked, change: Value| is_eligible(asked, &payment(change));
        let own = asked();
        assert!(is(&own, json!({ "status": "failed" })));
        assert!(!is(
            &own,
            json!({ "status": "failed", "source_reference_id": "chk_2" })
        ));
        assert!(is(
            &own,
            json!({ "status": "captured", "source_reference_id": "chk_2" })
        ));
        let unnamed = Asked {
            source: Source::default(),
            ..own
        };
        assert!(!is(&unnamed, json!({ "status": "cancelled" })));
        for status in ACTIVE {
            assert!(is(&unnamed, json!({ "status": status })), "{status}");
        }
    }
}
