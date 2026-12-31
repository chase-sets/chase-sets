//! Finds out what came of a label that nobody has the answer for: `check` of `postage.ts`, with
//! `settleUnknown` and `settleFound`. It only ever looks at, or buys, the one shipment the purchase named
//! before it asked for its label, and the carrier never sells one shipment twice.

use crate::{
    channel_labels::{BUYS, Purchase},
    label_operations::Claim,
    label_orders::known,
    label_purchase::{Buying, Current},
    label_review::Carrier,
    label_sale::Sale,
    packages::uuid,
    postage::{Batch, Package, Postage},
    ship_to::{fields, record_of},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_easypost::{Missed, RefundStatus, Reviewed, Sold};
use chase_sets_fulfillment_postage_operation_runner::{
    operation::{AMBIGUOUS, INVOKING, SUCCEEDED},
    purchase::Reserved,
};
use http::StatusCode;
use serde_json::Value;

/// Why a purchase is closed whose label the carrier refunded before anybody paid for it.
const REFUNDED: &str = "label-refunded-at-provider";

/// `FoundLabel`: what is on the shipment of a purchase.
pub enum Found {
    Label(Box<Sold>),
    /// Its label came without the insurance that was asked for. Its shipment and its label, by name.
    Uninsured([String; 2]),
}

impl Found {
    /// `labelOn`: one without its insurance is only named, unless its postage went back already.
    fn of(sold: Sold) -> Self {
        if sold.insured || sold.refund == Some(RefundStatus::Refunded) {
            Self::Label(Box::new(sold))
        } else {
            Self::Uninsured([sold.shipment_id, sold.label_id])
        }
    }
}

fn unanswered(error: chase_sets_easypost::Error) -> Failed {
    Failed(error.code())
}

impl Sale<'_> {
    /// `settleFound`: a label that stands is recorded and charged. One the carrier refunded is not charged,
    /// and while it decides on a refund nothing is charged and nothing closes.
    pub async fn settle(
        &self,
        package: &Package,
        claim: &Claim,
        found: Result<Option<Found>, Failed>,
    ) -> Result<(), Failed> {
        let found = found.unwrap_or_else(|error| {
            tracing::warn!(operation = %claim.id, %error, "What came of buying a label is still not known.");
            None
        });
        match found {
            Some(Found::Uninsured([shipment, label])) => {
                self.give_back(package, claim, AMBIGUOUS, [&shipment, &label])
                    .await
            }
            Some(Found::Label(sold)) => match sold.refund {
                Some(RefundStatus::Refunded) => {
                    self.close(claim, package, AMBIGUOUS, REFUNDED).await
                }
                // A charge now would be for a label that may yet be refunded.
                Some(RefundStatus::Submitted) => {
                    self.lets_go(claim, package).await;
                    Ok(())
                }
                Some(RefundStatus::Rejected) | None => {
                    self.bought(package, claim, AMBIGUOUS, &sold).await
                }
            },
            // The next check can try again at once.
            None => {
                self.lets_go(claim, package).await;
                Ok(())
            }
        }
    }

    /// `labelOn`: the label on the one shipment of a purchase, where it has one. Asking never buys.
    pub async fn look(&self, asked: &Reviewed<'_>) -> Result<Option<Found>, Failed> {
        let sold = self.carrier.easypost.sold(asked.shipment, asked.insurance);
        match sold.await.map_err(unanswered)? {
            Some(sold) if sold.shipment_id != asked.shipment => {
                Err(Failed("a carrier that answers for another shipment".into()))
            }
            sold => Ok(sold.map(Found::of)),
        }
    }

    /// Buys that same shipment now, which had no label. None as long as nobody can say what came of it.
    pub async fn buy_again(
        &self,
        package: &Package,
        claim: &Claim,
        asked: &Reviewed<'_>,
    ) -> Result<Option<Found>, Failed> {
        // A hold that ended by itself is placed again, if the seller's wallet covers it.
        let paid = self.paid_for(package)?;
        let held = self.postage.labels.hold(&self.funds(claim, &paid)).await?;
        if held != Reserved::Held {
            return Ok(None);
        }
        match self.carrier.easypost.buy_reviewed(asked).await {
            Ok(sold) => Ok(Some(Found::of(sold))),
            Err(Missed::Uninsured(bought)) => Ok(Some(Found::Uninsured([
                bought.shipment_id,
                bought.label_id,
            ]))),
            // The first request for it may still be on its way, so this does not say that nothing was bought.
            Err(Missed::Declined(_)) => Ok(None),
            Err(Missed::Unknown(error)) => Err(unanswered(error)),
        }
    }
}

impl Buying<'_> {
    /// `settleUnknown`
    async fn settle(&self, package: &Package, purchase: &Purchase) -> Result<(), Failed> {
        let named = purchase
            .shipment
            .as_deref()
            .zip(purchase.service.as_deref());
        let Some((shipment, service)) = named else {
            return Ok(());
        };
        let labels = &self.sale.postage.labels;
        let Some(claim) = labels.claim(purchase, BUYS).await? else {
            return Ok(());
        };
        let asked = Reviewed {
            shipment,
            service,
            insurance: purchase.insurance.as_deref(),
            cents: package.cents,
            currency: package.stored["currency"].as_str().unwrap_or_default(),
            is_sold: self.sale.is_sold(),
        };
        let found = self.find(package, &claim, &asked).await;
        self.sale.settle(package, &claim, found).await
    }

    /// The label on the one shipment of a purchase. Where it has none it is bought now, if its package can
    /// still be bought exactly as it was reviewed. None as long as nobody can say.
    async fn find(
        &self,
        package: &Package,
        claim: &Claim,
        asked: &Reviewed<'_>,
    ) -> Result<Option<Found>, Failed> {
        if let Some(found) = self.sale.look(asked).await? {
            return Ok(Some(found));
        }
        let records: Vec<&str> = package.orders.iter().map(|(id, _)| id.as_str()).collect();
        let orders = known(self.sale.postage.ready_orders(&records).await, "orders");
        let Some(orders) = orders else {
            return Ok(None);
        };
        let Current::Buys(..) = self.current(package, orders).await? else {
            return Ok(None);
        };
        self.sale.buy_again(package, claim, asked).await
    }
}

impl Postage<'_> {
    /// `check`: goes on with one package whose label may have been bought. One that another request is
    /// buying is left to it until its claim lapses.
    async fn check(
        &self,
        carrier: &Carrier<'_>,
        batch: &Batch,
        record: &str,
    ) -> Result<Answer, Failed> {
        let package = batch.packages.iter().find(|own| own.record == record);
        let purchase = self.purchases(batch).await?.remove(record);
        if let Some((package, purchase)) = package.zip(purchase) {
            let is_lapsed = purchase.is(INVOKING) && !purchase.is_claimed;
            let mut purchase = purchase;
            if is_lapsed || purchase.is(AMBIGUOUS) {
                // Its address may be needed to buy it now, and only the TypeScript API asks a channel for one.
                let records: Vec<&str> = package.orders.iter().map(|(id, _)| id.as_str()).collect();
                if self.is_with_channel(&records).await? {
                    return Ok(Answer::relayed());
                }
            }
            if is_lapsed {
                purchase = self.labels.expire(purchase).await?;
            }
            let buying = Buying::of(self, carrier, batch)?;
            if purchase.is(SUCCEEDED) {
                buying.sale.finish(package, &purchase).await?;
            } else if purchase.is(AMBIGUOUS) {
                buying.settle(package, &purchase).await?;
            }
            self.follow_packages(batch).await?;
        }
        Ok(Answer::ok(self.told(batch, None).await?))
    }
}

/// Which package of which batch a request names, and whether its label is given up even without a refund.
/// Only a void may say so.
fn asked(body: Option<&Value>, is_void: bool) -> Option<(&str, &str, bool)> {
    let named = ["attempt", "recordId"];
    let own = |names: &[&str]| fields(body, names);
    let (fields, without_refund) = match own(&named) {
        Some(fields) => (fields, false),
        None if is_void => {
            let fields = own(&[named[0], named[1], "withoutRefund"])?;
            (fields, fields.get("withoutRefund")?.as_bool()?)
        }
        None => return None,
    };
    Some((uuid(fields, "attempt")?, record_of(fields)?, without_refund))
}

/// Checks on one label of a batch, or voids it, for a caller who may. Without an account at the carrier there is no
/// `postage`, and nothing is read.
pub async fn make(
    postage: Option<(&Postage<'_>, Carrier<'_>)>,
    body: Body,
    is_void: bool,
) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some((postage, carrier)) = postage else {
        return Ok(Answer::relayed());
    };
    let Some((attempt, record, without_refund)) = asked(body.as_ref(), is_void) else {
        let (status, code) = (StatusCode::BAD_REQUEST, "validation_failed");
        return Ok(Answer::refused(status, code, None));
    };
    match postage.batch(attempt).await? {
        Some(batch) if is_void => {
            let void = postage.void(&carrier, &batch, record, without_refund);
            void.await
        }
        Some(batch) => postage.check(&carrier, &batch, record).await,
        None => Ok(Answer::refused(StatusCode::NOT_FOUND, "not_found", None)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_easypost::Mode;
    use serde_json::json;

    fn sold(insured: bool, refund: Option<RefundStatus>) -> Sold {
        Sold {
            mode: Mode::Test,
            shipment_id: "shp_1".into(),
            label_id: "pl_1".into(),
            carrier: "USPS".into(),
            service: "Priority".into(),
            document_url: None,
            tracking: None,
            tracking_url: None,
            amount_cents: Some(812),
            currency: Some("USD".into()),
            refund,
            insured,
        }
    }

    #[test]
    fn a_label_without_its_insurance_is_no_label_until_its_postage_is_back() {
        for (insured, refund, is_label) in [
            (true, None, true),
            (true, Some(RefundStatus::Submitted), true),
            (false, None, false),
            (false, Some(RefundStatus::Submitted), false),
            (false, Some(RefundStatus::Rejected), false),
            (false, Some(RefundStatus::Refunded), true),
        ] {
            let found = Found::of(sold(insured, refund));
            let told = matches!(found, Found::Label(_));
            assert_eq!(told, is_label, "{insured} {refund:?}");
        }
    }

    #[test]
    fn a_check_or_a_void_names_one_package_of_one_batch() {
        let attempt = "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f";
        let record = format!("cfr_{}", "a1".repeat(32));
        let right = json!({ "attempt": attempt, "recordId": record });
        let named = |without_refund| Some((attempt, record.as_str(), without_refund));
        for is_void in [false, true] {
            assert_eq!(asked(Some(&right), is_void), named(false));
        }
        for without_refund in [false, true] {
            let mut more = right.clone();
            more["withoutRefund"] = without_refund.into();
            assert_eq!(asked(Some(&more), true), named(without_refund));
            assert_eq!(asked(Some(&more), false), None);
        }
        for wrong in [
            json!({ "attempt": attempt }),
            json!({ "recordId": record }),
            json!({ "attempt": attempt, "recordId": "cfr_1" }),
            json!({ "attempt": attempt.to_uppercase(), "recordId": record }),
            json!({ "attempt": attempt, "recordId": record, "more": 1 }),
            json!({ "attempt": attempt, "recordId": record, "withoutRefund": null }),
            json!([attempt, record]),
        ] {
            assert_eq!(asked(Some(&wrong), true), None, "{wrong}");
        }
        assert_eq!(asked(None, true), None);
    }
}
