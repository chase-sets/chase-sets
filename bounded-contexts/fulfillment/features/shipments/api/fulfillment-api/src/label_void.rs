//! Gives a bought label of a batch back to the carrier: `void` of `postage.ts`, with `startChannelLabelVoid`
//! and `settleVoid`. A label has one void, and it is stored before the carrier is asked. From then on its
//! package cannot be marked shipped, unless the carrier refuses.

use crate::{
    batches::void_key,
    channel_labels::{BUYS, Labels, Purchase, VOIDED},
    label_operations::{Claim, Moved},
    label_review::Carrier,
    label_words,
    packages::texts,
    postage::{Batch, Package, Postage},
};
use chase_sets_api_mounts::{Answer, Failed, rows::unread};
use chase_sets_easypost::{EasyPost, RefundStatus};
use chase_sets_event_store::{Context, DbError, Param, Session, Type, column, now};
use chase_sets_fulfillment_postage_operation_runner::{
    Request,
    operation::{APPLIED, CLOSE_PURCHASE, FAILED, Move, REJECTED, RESERVED, SUCCEEDED, VOID_LABEL},
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// The one void a label can have, by the key that names its purchase.
const FIND: &str = "\
SELECT operation_id, status, lifecycle_generation, request_json
FROM fulfillment_postage_label_operations
WHERE tenant_id = $1
  AND seller_account_id = $2
  AND key_digest = $3
  AND subject_kind = 'channel-fulfillment-record'
  AND operation_kind = 'void-label'";

/// The row of a bought return label, held until its void is stored.
const RETURN: &str = "\
SELECT 1
FROM fulfillment_postage_label_operations
WHERE operation_id = $1
  AND tenant_id = $2
  AND seller_account_id = $3
  AND subject_kind = 'channel-fulfillment-record'
  AND operation_kind = 'purchase-return-label'
  AND status = 'effect-applied'
FOR UPDATE";

/// A void as it was read.
struct Given<'a> {
    id: String,
    status: String,
    generation: i32,
    request: Value,
    tenant: &'a str,
    /// The first order in the label's package.
    subject: &'a str,
}

/// Whether anything is left to do for a void now.
#[derive(Debug, Eq, PartialEq)]
enum Came {
    /// It ended, or its claim did.
    Done,
    /// The carrier has yet to decide. The reconciliation looks at it again.
    Waits,
}

impl Labels<'_> {
    async fn void_of<'p>(
        &self,
        session: &mut Session,
        [tenant, subject, purchase]: [&'p str; 3],
    ) -> Result<Option<Given<'p>>, DbError> {
        let key = void_key(purchase);
        let of: [Param<'_>; 3] = [
            (&tenant, Type::TEXT),
            (&self.context.for_account_id, Type::TEXT),
            (&key, Type::TEXT),
        ];
        let rows = session.query(FIND, &of).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(Given {
            id: column(row, 0)?,
            status: column(row, 1)?,
            generation: column(row, 2)?,
            request: column(row, 3)?,
            tenant,
            subject,
        }))
    }

    /// `closeGivenUpLabel`: closes the purchase of a label that is given up, and the places of the other
    /// orders in its package, so that each can have a new label.
    async fn gives_up(
        &self,
        session: &mut Session,
        void: &Given<'_>,
        request: &Request,
    ) -> Result<(), DbError> {
        let others = request.records.iter().skip(1);
        let others: Vec<&str> = others.map(String::as_str).collect();
        let (at, others) = (now(), others.as_slice());
        let of: [Param<'_>; 7] = [
            (&void.tenant, Type::TEXT),
            (&self.context.for_account_id, Type::TEXT),
            (&request.purchase, Type::TEXT),
            texts(&others),
            (&request.batch, Type::TEXT),
            (&at, Type::TEXT),
            (&void.subject, Type::TEXT),
        ];
        session.execute(CLOSE_PURCHASE, &of).await.map(|_| ())
    }

    /// `startChannelLabelVoid`: stores the void of a bought label, or finds the one it has. None for a label
    /// that is not bought any more, or whose package was sent off. The purchase stays locked until this is
    /// stored, and marking its package shipped takes the same lock.
    async fn start_void<'p>(
        &self,
        purchase: &'p Purchase,
        asked: &Value,
    ) -> Result<Option<Given<'p>>, Failed> {
        let request = Request::read(asked).ok_or_else(unread)?;
        let mut session = self.db.session().await?;
        session.begin().await?;
        if !self
            .is_unshipped(&mut session, &purchase.tenant, &purchase.id)
            .await?
        {
            session.rollback().await?;
            return Ok(None);
        }
        let void = self.stores_void(&mut session, purchase, asked).await?;
        // The carrier answers once. Where it refused before, the label is given up without asking again.
        if void.status == FAILED && request.gives_up(purchase.is_real) {
            self.gives_up(&mut session, &void, &request).await?;
        }
        session.commit().await?;
        Ok(Some(void))
    }

    /// Stores the void of a label whose row this transaction holds, or finds the one it has.
    async fn stores_void<'p>(
        &self,
        session: &mut Session,
        purchase: &'p Purchase,
        asked: &Value,
    ) -> Result<Given<'p>, Failed> {
        let of = [&*purchase.tenant, &*purchase.subject, &*purchase.id];
        if let Some(void) = self.void_of(session, of).await? {
            return Ok(void);
        }
        let (text, at) = (js::stringify(asked), now());
        let new: [Param<'_>; 4] = [
            (&purchase.id, Type::TEXT),
            (&purchase.tenant, Type::TEXT),
            (&text, Type::TEXT),
            (&at, Type::TEXT),
        ];
        session.query(VOID_LABEL, &new).await?;
        let stored = self.void_of(session, of).await?;
        stored.ok_or_else(|| Failed("an order whose seller and tenant are not known".into()))
    }

    /// `startReturnLabelVoid` and `settleVoid` of a return label, or whether it is not bought any more. Its
    /// purchase stays as it is: the void says how the label stands.
    pub async fn void_return(
        &self,
        easypost: &EasyPost,
        purchase: &Purchase,
        asked: &Value,
    ) -> Result<bool, Failed> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        let of: [Param<'_>; 3] = [
            (&purchase.id, Type::TEXT),
            (&purchase.tenant, Type::TEXT),
            (&self.context.for_account_id, Type::TEXT),
        ];
        if session.query(RETURN, &of).await?.is_empty() {
            session.rollback().await?;
            return Ok(false);
        }
        let void = self.stores_void(&mut session, purchase, asked).await?;
        session.commit().await?;
        drop(session);
        self.settle_asked(easypost, &void).await;
        Ok(true)
    }

    /// Asks for the refund of a void that is stored. Without an answer now the reconciliation asks again.
    async fn settle_asked(&self, easypost: &EasyPost, void: &Given<'_>) {
        if let Err(error) = self.settle_void(easypost, void).await {
            tracing::warn!(operation = %void.id, %error, "A label's refund could not be asked for.");
        }
    }

    /// `settleVoid`: takes a void as far as the carrier's answer allows. Each step is stored before the
    /// next, so doing this again never asks for or returns the money twice.
    async fn settle_void(&self, easypost: &EasyPost, void: &Given<'_>) -> Result<(), Failed> {
        if ![RESERVED, SUCCEEDED].contains(&&*void.status) {
            return Ok(());
        }
        let mut session = self.db.session().await?;
        let (id, status) = (void.id.clone(), void.status.as_str());
        let claim = Claim::of(&mut session, void.tenant, id, void.generation, status, BUYS);
        let claim = claim.await?;
        drop(session);
        // Another request has it, or the reconciliation.
        let Some(claim) = claim else {
            return Ok(());
        };
        let came = self.asks_back(easypost, void, &claim).await;
        if !matches!(came, Ok(Came::Done)) {
            let mut session = self.db.session().await?;
            claim.release(&mut session, void.tenant).await?;
        }
        came.map(|_| ())
    }

    async fn asks_back(
        &self,
        easypost: &EasyPost,
        void: &Given<'_>,
        claim: &Claim,
    ) -> Result<Came, Failed> {
        let is_real = self.mode == "production";
        let request = Request::read(&void.request).ok_or_else(unread)?;
        let refund = easypost.refund(&request.shipment).await;
        let refund = refund.map_err(|error| Failed(error.code()))?;
        let at = now();
        let answer = js::stringify(&json!({
            "status": refund.status.as_str(),
            "refundReference": refund.reference,
        }));
        let answered = Move {
            invoked: Some(true),
            result: Some(&answer),
            ..Move::to(SUCCEEDED)
        };
        let is_refused = refund.status == RefundStatus::Rejected;
        // The carrier's first answer gives the label up, whatever becomes of its money. A real one it refuses
        // stays usable, unless its seller agreed to lose its postage.
        let gives_up = void.status == RESERVED && (!is_refused || request.gives_up(is_real));
        if is_refused || gives_up {
            let to = if is_refused {
                Move {
                    to: FAILED,
                    why: Some(REJECTED),
                    completed: Some(&at),
                    ..answered
                }
            } else {
                answered
            };
            let mut session = self.db.session().await?;
            session.begin().await?;
            let moved = claim
                .shift(&mut session, void.tenant, &void.status, &to)
                .await?;
            if moved != Moved::Now {
                // The next one who asks is told the same.
                session.rollback().await?;
                return Ok(Came::Done);
            }
            if gives_up {
                self.gives_up(&mut session, void, &request).await?;
            }
            session.commit().await?;
            if is_refused {
                return Ok(Came::Done);
            }
        }
        // A test label cost nothing.
        if is_real {
            if refund.status != RefundStatus::Refunded {
                return Ok(Came::Waits);
            }
            // It is recorded for whoever asked for the void first, whose request is another one by now.
            let context = Context {
                tenant_id: request.tenant.clone(),
                performed_by_user_id: request.user.clone(),
                trace: None,
                ..self.context.clone()
            };
            let payer = Labels {
                context: &context,
                ..*self
            };
            let credited = payer.pays(|wallet, at| Ok((request.credit(wallet, at)?, ())));
            credited.await?;
        }
        let mut session = self.db.session().await?;
        let applied = Move {
            to: APPLIED,
            completed: Some(&at),
            ..answered
        };
        claim
            .shift(&mut session, void.tenant, SUCCEEDED, &applied)
            .await?;
        Ok(Came::Done)
    }

    /// Asks for the refund of a label that was given back before anybody paid for it. Where the carrier does
    /// not answer now, the reconciliation asks.
    pub async fn refund_unused(&self, easypost: &EasyPost, package: &Package, purchase: &str) {
        let asks = async {
            let of = [&*package.tenant, &*package.record, purchase];
            let mut session = self.db.session().await?;
            let void = self.void_of(&mut session, of).await?;
            drop(session);
            match void {
                Some(void) => self.settle_void(easypost, &void).await,
                None => Ok(()),
            }
        };
        if let Err(error) = asks.await {
            tracing::warn!(operation = purchase, %error, "An unused label's refund could not be asked for.");
        }
    }
}

/// `ChannelLabelVoidRequest`
pub fn request(
    batch: &str,
    package: &Package,
    (purchase, shipment): (&str, &str),
    context: &Context,
    without_refund: bool,
) -> Value {
    let (records, orders): (Vec<&String>, Vec<&String>) =
        package.orders.iter().map(|(id, own)| (id, own)).unzip();
    let mut request = json!({
        "batch": batch,
        "purchaseOperationId": purchase,
        "providerShipmentId": shipment,
        "recordIds": records,
        "orderReferences": orders,
        "requestedBy": {
            "tenantId": context.tenant_id,
            "userId": context.performed_by_user_id,
        },
    });
    if without_refund {
        request["withoutRefund"] = true.into();
    }
    request
}

fn not_voidable() -> Answer {
    let (status, code) = (StatusCode::CONFLICT, "not_voidable");
    let mut answer = Answer::error(status, code, label_words::NOT_VOIDABLE);
    answer.body["error"]["nextAction"] = label_words::GO_BACK.into();
    answer
}

impl Postage<'_> {
    /// `void`: gives one package's label back. Asked again it goes on with the same void, or gives up a label
    /// that was refused before.
    pub async fn void(
        &self,
        carrier: &Carrier<'_>,
        batch: &Batch,
        record: &str,
        without_refund: bool,
    ) -> Result<Answer, Failed> {
        let package = batch.packages.iter().find(|own| own.record == record);
        let purchase = self.purchases(batch).await?.remove(record);
        let Some((package, purchase)) = package.zip(purchase) else {
            return Ok(not_voidable());
        };
        if purchase.why.as_deref() != Some(VOIDED) {
            let labels = &self.labels;
            let is_ours = purchase.is(APPLIED) && purchase.is_refundable(labels.mode);
            let Some(shipment) = purchase.shipment.as_deref().filter(|_| is_ours) else {
                return Ok(not_voidable());
            };
            let of = (purchase.id.as_str(), shipment);
            let name = batch.named("batch")?;
            let asked = request(name, package, of, labels.context, without_refund);
            if let Some(void) = labels.start_void(&purchase, &asked).await? {
                // Without an answer now the package says that it is asked for.
                labels.settle_asked(carrier.easypost, &void).await;
            } else {
                // Another request may have given this label up meanwhile. Then the package says how that stands.
                let current = self.purchases(batch).await?.remove(record);
                if current.and_then(|current| current.why).as_deref() != Some(VOIDED) {
                    return Ok(not_voidable());
                }
            }
        }
        Ok(Answer::ok(self.told(batch, None).await?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_void_names_every_order_of_its_package() {
        let stored = json!({
            "recordId": "cfr_1",
            "externalOrderReference": "A-1",
            "tenantId": "tnt_worker",
            "mailpiece": "parcel",
            "service": "Priority",
            "amountCents": 812,
            "currency": "USD",
            "others": [{ "recordId": "cfr_2", "externalOrderReference": "A-2", "version": 1 }],
        });
        let package = Package::read(&stored).unwrap();
        let context = Context {
            tenant_id: "tnt_identity".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            trace: None,
        };
        let told = |without_refund| {
            let of = ("pop_1", "shp_1");
            request("cpb_1", &package, of, &context, without_refund)
        };
        let plain = json!({
            "batch": "cpb_1",
            "purchaseOperationId": "pop_1",
            "providerShipmentId": "shp_1",
            "recordIds": ["cfr_1", "cfr_2"],
            "orderReferences": ["A-1", "A-2"],
            "requestedBy": { "tenantId": "tnt_identity", "userId": "usr_1" },
        });
        assert_eq!(told(false), plain);
        assert_eq!(told(true)["withoutRefund"], true);
        // The reconciliation reads it.
        let read = Request::read(&told(true)).unwrap();
        assert_eq!(read.records, ["cfr_1", "cfr_2"]);
        assert!(read.gives_up(true) && Request::read(&plain).unwrap().gives_up(false));
        assert!(!Request::read(&plain).unwrap().gives_up(true));
    }
}
