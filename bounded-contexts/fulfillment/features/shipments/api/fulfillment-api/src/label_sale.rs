//! Buys one label, whatever confirmed it: what `buyOne` of `postage.ts` and `purchase` of `return-label.ts` do
//! alike once a purchase is claimed. Its price is held, its one shipment is made and recorded, and then its label
//! is asked for once. What came of asking and is not known is left to the reconciliation.

use crate::{
    channel_labels::{BUYS, Purchase},
    label_operations::{Claim, Moved, provider_key},
    label_review::Carrier,
    postage::{Package, Postage},
};
use chase_sets_api_mounts::{Failed, rows::unread};
use chase_sets_easypost::{Declined, Missed, Order as Parcel, Reviewed, Sold};
use chase_sets_event_store::now;
use chase_sets_fulfillment_postage_operation_runner::{
    carrier::on_shipment,
    operation::{
        AMBIGUOUS, FAILED, INVOKING, Move, NOT_PURCHASED, RESERVED, SUCCEEDED, UNINSURED, UNKNOWN,
    },
    purchase::{self, Funds, Reserved, void_request},
};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};

/// How long it is tried to store a label that was bought.
const STORES: Duration = Duration::from_secs(20);

pub const UNCOVERED: &str = "funding-insufficient";
pub const UNFUNDED: &str = "funding-unavailable";
pub const NOT_LIVE: &str = "test-only";
pub const NO_SERVICE: &str = "service-unavailable";
pub const DEARER: &str = "rate-changed";

fn why(declined: Declined) -> &'static str {
    match declined {
        Declined::Mode => NOT_LIVE,
        Declined::Service => NO_SERVICE,
        Declined::Price => DEARER,
    }
}

/// What came of getting a purchase ready to ask for its label.
pub enum Next {
    /// It is asked for on this shipment of the carrier.
    Asks(String),
    Closes(String),
    /// Nothing new starts any more, so a later request goes on with it.
    Waits,
    /// Another request has it.
    Lost,
}

impl Next {
    pub fn closes(why: &str) -> Self {
        Self::Closes(why.to_owned())
    }
}

/// The purchases of one request of a seller.
pub struct Sale<'a> {
    pub postage: &'a Postage<'a>,
    pub carrier: &'a Carrier<'a>,
    /// The batch that confirmed them. A return label has none.
    batch: Option<&'a str>,
    /// The first thing that could not be read or stored. What is recorded is then not known for certain, so
    /// nothing new starts in this request.
    pub wrong: OnceLock<Failed>,
}

impl<'a> Sale<'a> {
    pub fn of(postage: &'a Postage<'a>, carrier: &'a Carrier<'a>, batch: Option<&'a str>) -> Self {
        Self {
            postage,
            carrier,
            batch,
            wrong: OnceLock::new(),
        }
    }

    pub fn is_halted(&self) -> bool {
        self.wrong.get().is_some()
    }

    async fn shift(
        &self,
        claim: &Claim,
        package: &Package,
        from: &str,
        to: &Move<'_>,
    ) -> Result<Moved, Failed> {
        let mut session = self.postage.db.session().await?;
        Ok(claim.shift(&mut session, &package.tenant, from, to).await?)
    }

    /// Hands a purchase back as it is, for a later request. What the wallet holds for it stays with it.
    pub async fn lets_go(&self, claim: &Claim, package: &Package) {
        let released = async {
            let mut session = self.postage.db.session().await?;
            claim.release(&mut session, &package.tenant).await
        };
        if let Err(error) = released.await {
            // It lapses.
            tracing::warn!(operation = %claim.id, %error, "A purchase could not be handed back.");
        }
    }

    pub async fn close(
        &self,
        claim: &Claim,
        package: &Package,
        from: &str,
        why: &str,
    ) -> Result<(), Failed> {
        let labels = &self.postage.labels;
        labels
            .close_unbought(claim, &package.tenant, from, why)
            .await
            .map(|_| ())
    }

    /// What the seller's wallet pays for.
    pub fn paid_for(&self, package: &Package) -> Result<purchase::Package, Failed> {
        let of = |name: &str| package.stored.get(name).and_then(Value::as_str);
        let orders = package.orders.iter();
        Ok(purchase::Package {
            record: package.record.clone(),
            tenant: package.tenant.clone(),
            orders: orders.map(|(_, reference)| reference.clone()).collect(),
            cents: package.cents,
            currency: of("currency").ok_or_else(unread)?.to_owned(),
            is_parcel: of("mailpiece") == Some("parcel"),
        })
    }

    pub fn funds<'f>(&'f self, claim: &'f Claim, package: &'f purchase::Package) -> Funds<'f> {
        Funds {
            seller: self.postage.seller(),
            operation: &claim.id,
            package,
        }
    }

    /// Holds the price of a label and makes the shipment it is bought for, unless there is one. Nothing is
    /// bought yet.
    pub async fn begin(
        &self,
        package: &Package,
        purchase: &Purchase,
        claim: &Claim,
        request: &Value,
    ) -> Result<Next, Failed> {
        let labels = &self.postage.labels;
        let paid = self.paid_for(package)?;
        match labels.hold(&self.funds(claim, &paid)).await {
            Ok(Reserved::Held) => {}
            Ok(Reserved::Insufficient) => return Ok(Next::closes(UNCOVERED)),
            Ok(Reserved::Unavailable) => return Ok(Next::closes(UNFUNDED)),
            Err(error) => {
                tracing::warn!(operation = %claim.id, %error, "A label's price could not be held.");
                return Ok(Next::closes(UNFUNDED));
            }
        }
        // The wallet may have answered after the claim was over. A purchase that closed meanwhile returned
        // what was not held yet, so this is returned here, or it would stay held for nothing.
        let same = Move::to(RESERVED);
        if self.shift(claim, package, RESERVED, &same).await? != Moved::Now {
            let after = labels.again(purchase).await?;
            let is_closed = after.is_some_and(|after| {
                after.why.is_some() && (after.is(RESERVED) || after.is(FAILED))
            });
            if is_closed {
                labels.release(&claim.id).await?;
            }
            return Ok(Next::Lost);
        }
        if self.is_halted() {
            return Ok(Next::Waits);
        }
        // Every request for this package buys this one shipment and never makes another.
        if let Some(shipment) = &purchase.shipment {
            return Ok(Next::Asks(shipment.clone()));
        }
        let shipment = match self.shipment(&purchase.key, request).await {
            Ok(shipment) => shipment,
            Err(why) => return Ok(Next::closes(why)),
        };
        let recorded = Move {
            ids: [Some(&shipment), None, None],
            ..Move::to(RESERVED)
        };
        if self.shift(claim, package, RESERVED, &recorded).await? != Moved::Now {
            return Ok(Next::Lost);
        }
        Ok(if self.is_halted() {
            Next::Waits
        } else {
            Next::Asks(shipment)
        })
    }

    /// Goes on with a claimed purchase as it was found to stand. `request` is what its label is asked for
    /// with.
    pub async fn go_on(
        &self,
        package: &Package,
        claim: &Claim,
        next: Result<Next, Failed>,
        request: Option<&Value>,
    ) -> Result<(), Failed> {
        match next {
            Ok(Next::Asks(shipment)) => match request {
                Some(request) => self.ask(package, claim, request, &shipment).await,
                None => Err(unread()),
            },
            Ok(Next::Closes(why)) => self.close(claim, package, RESERVED, &why).await,
            Ok(Next::Lost) => Ok(()),
            Ok(Next::Waits) => {
                self.lets_go(claim, package).await;
                Ok(())
            }
            // Nothing was asked for yet.
            Err(why) => {
                self.lets_go(claim, package).await;
                Err(why)
            }
        }
    }

    /// Whether labels of this account are sold here: a real one costs money.
    pub fn is_sold(&self) -> bool {
        self.carrier.is_live || self.postage.labels.mode != "production"
    }

    /// Makes the shipment a label is bought for, or says why there is none. It buys nothing, so where it
    /// fails nothing was bought.
    async fn shipment(&self, key: &str, request: &Value) -> Result<String, &'static str> {
        if !self.is_sold() {
            return Err(NOT_LIVE);
        }
        let parcel = Parcel::read(&provider_key(key), request).ok_or(NOT_PURCHASED)?;
        let made = self.carrier.easypost.create(&parcel).await;
        made.map_err(|missed| match missed {
            Missed::Declined(declined) => why(declined),
            Missed::Uninsured(_) | Missed::Unknown(_) => NOT_PURCHASED,
        })
    }

    /// Asks the carrier for the label, once. From here on the claim is kept while the purchase may say that
    /// the label is being asked for: the reconciliation finds such a one when its claim has lapsed, and
    /// never when it has none.
    async fn ask(
        &self,
        package: &Package,
        claim: &Claim,
        request: &Value,
        shipment: &str,
    ) -> Result<(), Failed> {
        let invoking = Move {
            invoked: Some(true),
            ..Move::to(INVOKING)
        };
        if self.shift(claim, package, RESERVED, &invoking).await? != Moved::Now {
            return Ok(());
        }
        if self.is_halted() {
            let back = Move {
                invoked: Some(false),
                ..Move::to(RESERVED)
            };
            if self.shift(claim, package, INVOKING, &back).await? == Moved::Now {
                self.lets_go(claim, package).await;
            }
            return Ok(());
        }
        let currency = package.stored.get("currency").and_then(Value::as_str);
        let reviewed = Reviewed {
            shipment,
            service: request["serviceLevel"].as_str().ok_or_else(unread)?,
            insurance: request["insuranceAmount"].as_str(),
            cents: package.cents,
            currency: currency.unwrap_or_default(),
            is_sold: self.is_sold(),
        };
        match self.carrier.easypost.buy_reviewed(&reviewed).await {
            Ok(sold) => self.bought(package, claim, INVOKING, &sold).await,
            Err(Missed::Uninsured(sold)) => {
                let label = [&sold.shipment_id, &sold.label_id];
                self.give_back(package, claim, INVOKING, label).await
            }
            // This is the first time it is asked for, so nothing was bought.
            Err(Missed::Declined(declined)) => {
                let labels = &self.postage.labels;
                labels
                    .close_refused(claim, &package.tenant, why(declined))
                    .await
                    .map(|_| ())
            }
            Err(Missed::Unknown(error)) => {
                let error = error.code();
                tracing::warn!(operation = %claim.id, error, "What came of buying a label is not known.");
                let unknown = Move {
                    invoked: Some(true),
                    why: Some(UNKNOWN),
                    ..Move::to(AMBIGUOUS)
                };
                // Its seller can have it checked at once.
                if self.shift(claim, package, INVOKING, &unknown).await? == Moved::Now {
                    self.lets_go(claim, package).await;
                }
                Ok(())
            }
        }
    }

    /// `recordBought`: stores a label, and charges it. Where it cannot be stored the reconciliation finds it
    /// on its shipment.
    pub async fn bought(
        &self,
        package: &Package,
        claim: &Claim,
        from: &str,
        sold: &Sold,
    ) -> Result<(), Failed> {
        let paid = self.paid_for(package)?;
        let label = on_shipment(sold, &now());
        let result = js::stringify(&label);
        // A letter's barcode is no tracking number.
        let tracking = sold.tracking.as_deref().filter(|_| paid.is_parcel);
        let recorded = Move {
            invoked: Some(true),
            ids: [
                Some(sold.shipment_id.as_str()),
                Some(sold.label_id.as_str()),
                tracking,
            ],
            result: Some(&result),
            ..Move::to(SUCCEEDED)
        };
        let began = Instant::now();
        let moved = loop {
            match self.shift(claim, package, from, &recorded).await {
                Err(_) if began.elapsed() < STORES => {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                moved => break moved?,
            }
        };
        if moved == Moved::Lost {
            tracing::warn!(operation = %claim.id, "A label was bought after its claim was over.");
            return Ok(());
        }
        let funds = self.funds(claim, &paid);
        let labels = &self.postage.labels;
        labels.charge(claim, &package.tenant, &funds, &label).await
    }

    /// `giveBackUninsured`: its seller is charged nothing and never gets the label. The carrier is
    /// asked for the refund once nothing is held for it any more.
    pub async fn give_back(
        &self,
        package: &Package,
        claim: &Claim,
        from: &str,
        [shipment, label]: [&String; 2],
    ) -> Result<(), Failed> {
        let paid = self.paid_for(package)?;
        let context = self.postage.labels.context;
        let by = (
            context.tenant_id.as_str(),
            context.performed_by_user_id.as_str(),
        );
        let request = void_request(self.batch, &claim.id, shipment, &paid, by);
        let mut session = self.postage.db.session().await?;
        let given = claim
            .give_back_uncharged(&mut session, &package.tenant, from, label, &request)
            .await?;
        drop(session);
        if given != Moved::Now {
            return Ok(());
        }
        // An operator must see when this keeps happening.
        tracing::warn!(
            operation = %claim.id,
            shipment,
            "A label was sold without the insurance asked for."
        );
        let closed = self.close(claim, package, RESERVED, UNINSURED).await;
        let labels = &self.postage.labels;
        labels
            .refund_unused(self.carrier.easypost, package, &claim.id)
            .await;
        closed
    }

    /// `finishBought`: charges a label that an earlier request bought.
    pub async fn finish(&self, package: &Package, purchase: &Purchase) -> Result<(), Failed> {
        let labels = &self.postage.labels;
        if purchase.label.is_null() {
            return Ok(());
        }
        let Some(claim) = labels.claim(purchase, BUYS).await? else {
            return Ok(());
        };
        let paid = self.paid_for(package)?;
        let funds = self.funds(&claim, &paid);
        let (tenant, label) = (&package.tenant, &purchase.label);
        labels.charge(&claim, tenant, &funds, label).await
    }
}
