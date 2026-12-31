//! A new payment: what its orders cost, what is known of whoever pays, the reservation that keeps a second one from
//! being made for them, and the event that says all of it before Stripe is asked. The middle of `createAccountPayment`
//! of `runtime.ts`, with the statements behind it.

use super::{
    Halt, Starter,
    asked::{Asked, Buyer},
    held::{self, Held},
    priced::{Concerns, Parts, Risk, USUAL},
    refused,
    sent::{Way, Work},
    unknown,
};
use crate::{
    NAME, Row, changes, checkout, fees,
    keeping::{self, CONSENT},
    setups, text,
    webhook::declines,
};
use chase_sets_api_mounts::{
    Failed, money,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Param, Type, column, create_id, now};
use chase_sets_payments_payment_outcome_runner::{Branch, Payment, RECORDED, replay};
use chase_sets_policy_documents::{
    Definition,
    reads::{self, Policy, Wrong},
};
use chase_sets_projection_runner::{
    Fact, js,
    time::{self, Parsed},
};
use chase_sets_stripe::creation::{NewPayment, Request};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

/// `listPaymentOrderInputs`, as far as a payment needs it.
pub const ORDERS: &str = "\
SELECT order_id, status, seller_account_id, marketplace_sales_fee_lines, payment_deadline_at,
  total_amount::text AS total_amount,
  marketplace_sales_fee_amount::text AS marketplace_sales_fee_amount,
  authenticity_fee_amount::text AS authenticity_fee_amount,
  seller_net_amount::text AS seller_net_amount,
  seller_item_net_amount::text AS seller_item_net_amount,
  shipping_allowance_amount::text AS shipping_allowance_amount,
  seller_shipping_payout_amount::text AS seller_shipping_payout_amount,
  protection_amount::text AS protection_amount,
  protection_allowance_amount::text AS protection_allowance_amount,
  protection_overage_amount::text AS protection_overage_amount,
  seller_payout_amount::text AS seller_payout_amount
FROM payments_order_inputs
WHERE buyer_account_id = $1
  AND order_id = ANY($2)";

/// `getSavedCheckoutInstrument`
const SAVED: &str = "\
SELECT instrument_id, payment_method_category, provider_customer_reference, provider_reference, provider_fingerprint,
  confirmation_experience, readiness, consent_id, agent_grant_id
FROM payments_saved_checkout_instruments
WHERE account_id = $1
  AND instrument_id = $2";

pub const RISKS: &str = "payments-account-risk-source-projection";
/// `accountRiskCheckpointKeys`
pub const RISK_CHECKPOINTS: [&str; 2] = [
    "payments-account-risk-source-projection:settlement:v1",
    "payments-account-risk-source-projection:payments:v1",
];

/// `getPaymentAccountRiskSource`. That is one statement, so that a risk and whether one can be missing are read
/// together.
pub const RISK: &str = "SELECT
       (NOT EXISTS (
    SELECT 1
    FROM event_projection_group_generations AS generation
    WHERE generation.target_context_name = $2
      AND generation.projection_name = $3
      AND generation.state = 'active'
  ) OR EXISTS (
    SELECT 1
    FROM unnest($4::text[]) AS requested(checkpoint_key)
    LEFT JOIN event_subscription_checkpoints AS checkpoint
      ON checkpoint.checkpoint_key = requested.checkpoint_key
    LEFT JOIN event_projection_recovery_markers AS recovery
      ON recovery.projection_kind = 'subscription'
     AND recovery.projection_key = requested.checkpoint_key
    WHERE CASE
      WHEN checkpoint.last_global_position > 0
        THEN recovery.last_global_position IS NULL OR recovery.last_global_position < checkpoint.last_global_position
      ELSE recovery.last_global_position IS NULL AND (
      SELECT application.updated_at
      FROM event_subscription_applications AS application
      WHERE application.projection_key = requested.checkpoint_key AND application.status = 'applied'
      ORDER BY application.updated_at
      LIMIT 1
    ) IS NOT NULL
    END
  )) AS is_incomplete,
       COALESCE(risk.payout_review_hold, FALSE) AS is_held,
       COALESCE(risk.stripe_fraud_flag, FALSE) AS has_fraud,
       COALESCE(risk.stripe_review_open_count, 0) > 0 AS is_in_review
     FROM (VALUES ($1::text)) AS requested(account_id)
     LEFT JOIN payments_account_risk_sources AS risk ON risk.account_id = requested.account_id";

/// `reservePaymentCreation`
const RESERVE: &str = "\
INSERT INTO payments_payment_creation_reservations (
  payment_id, buyer_account_id, order_set_key, order_ids, source_context, source_reference_id, status,
  creation_protocol, created_at, updated_at
) VALUES (
  $1, $2, $3, $4::text::jsonb, $5, $6, 'active', 'record-before-send', $7::text::timestamptz, $7::text::timestamptz
)
ON CONFLICT DO NOTHING";

/// `lockMarkedPaymentCreationReservation`
const RESERVED: &str = "\
SELECT status
FROM payments_payment_creation_reservations
WHERE payment_id = $1 AND creation_protocol IS NOT NULL
FOR UPDATE";

/// `failMarkedPaymentCreationReservation`, for one that never set money aside.
const GIVE_UP: &str = "\
UPDATE payments_payment_creation_reservations
SET status = 'failed', release_pending = NULL, updated_at = now()
WHERE payment_id = $1 AND status = 'active' AND creation_protocol IS NOT NULL";

/// `recordPaymentProviderOperationPending`, for one that nobody can have recorded.
const OPERATE: &str = "\
INSERT INTO payments_provider_operations (
  operation_key, provider_name, operation_kind, account_id, payment_id, idempotency_key, status, created_at,
  updated_at, creation_protocol
) VALUES (
  $1, 'stripe', $2, $3, $4, $5, 'pending', $6::text::timestamptz, $6::text::timestamptz, 'record-before-send'
)";

/// `recordRequestPaymentCreationClaim`
const CLAIM: &str = "\
INSERT INTO payments_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
VALUES ('payment-creation', $1, $2, clock_timestamp() + interval '60 seconds', 1, clock_timestamp())";

const TOO_LATE: &str = "The time to pay for this order has passed.";
const NOT_FOUND: &str = "Saved checkout instrument was not found for this account.";
const NOT_READY: &str = "Saved checkout instrument is not ready for checkout.";
const NOT_BACKED: &str = "Saved checkout instrument is not backed by a processor payment method.";
const NOT_CHOSEN: &str = "Saved checkout instrument does not match the selected payment method.";
const POLICY_INVALID: &str = "card_authentication_policy_invalid";

/// `Date.now()`
pub(super) fn now_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(i64::MAX, |since| since.as_millis() as i64)
}

/// `cardAuthenticationPolicy`
#[derive(Clone, Copy)]
pub(crate) struct Authentication;

impl Policy for Authentication {
    fn definition(self) -> Definition {
        Definition {
            context: NAME,
            source: chase_sets_policy_documents::SOURCE,
            key: "payments.card-authentication",
            schema: "payments.card-authentication/v1: closed; highPaymentAmount and highSellerExposureAmount are positive two-decimal amounts",
        }
    }

    fn launch(self) -> Value {
        json!({
            "highPaymentAmount": money::amount(USUAL.payment),
            "highSellerExposureAmount": money::amount(USUAL.exposure),
        })
    }

    fn decode(self, stored: Value) -> Result<Value, Wrong> {
        if Concerns::of(&stored).is_some() {
            Ok(stored)
        } else {
            Err(Wrong::Refused(POLICY_INVALID.to_owned()))
        }
    }
}

/// The saved method it is paid with, as it is now.
#[derive(Debug, PartialEq)]
struct Saved {
    id: String,
    customer: String,
    reference: String,
    confirmation: String,
    consent: Option<String>,
    grant: Option<String>,
}

impl Saved {
    /// `resolveSavedCheckoutInstrument`
    fn of(row: &Row, method: &str) -> Result<Self, Halt> {
        let known = |column: &str| row.get(column).and_then(Value::as_str);
        let is_blank = |column: &str| known(column).is_none_or(|text| js::trim(text).is_empty());
        if known("readiness") != Some("ready") {
            return Err(refused(NOT_READY));
        }
        if is_blank("provider_customer_reference") || is_blank("provider_reference") {
            return Err(refused(NOT_BACKED));
        }
        if known("payment_method_category") != Some(method) {
            return Err(refused(NOT_CHOSEN));
        }
        let own = |column: &str| text(row, column).map(str::to_owned);
        Ok(Self {
            id: own("instrument_id")?,
            customer: own("provider_customer_reference")?,
            reference: own("provider_reference")?,
            confirmation: own("confirmation_experience")?,
            consent: known("consent_id").map(str::to_owned),
            grant: known("agent_grant_id").map(str::to_owned),
        })
    }
}

/// A payment that is not there yet.
pub(super) struct New<'a> {
    pub id: String,
    pub asked: &'a Asked,
    buyer: &'a Buyer,
    account: &'a str,
    /// What its buyer agreed to pay for paying.
    quote: Value,
    /// What Stripe is to collect, in cents.
    amount: i64,
    saved: Option<Saved>,
    /// Whether the method it is paid with is saved.
    saves: bool,
    parts: Parts,
    authentication: Option<(&'static str, Vec<&'static str>)>,
    at: String,
}

/// What a payment is told to Stripe by, and that is found out only once its orders are reserved.
#[derive(Debug, Default)]
pub(super) struct Names {
    customer: Option<String>,
    origin: Option<String>,
    consent: Option<String>,
}

/// `paymentPublicOrigin`
fn origin(site: &str) -> Result<Option<String>, Halt> {
    if js::trim(site).is_empty() {
        return Ok(None);
    }
    let site = Url::parse(site).ok();
    let site = site.filter(|site| matches!(site.scheme(), "http" | "https"));
    let site = site
        .ok_or_else(|| Halt::Failed("the site a payment is asked for on has no address".into()))?;
    Ok(Some(site.origin().ascii_serialization()))
}

impl New<'_> {
    fn branch(&self) -> Branch {
        match self.asked {
            Asked {
                granted: Some(_), ..
            } => Branch::Agentic,
            Asked { token: Some(_), .. } => Branch::Inline,
            _ if self.saved.is_some() => Branch::Saved,
            _ => Branch::Session,
        }
    }

    pub fn is_new_card(&self) -> bool {
        self.asked.token.is_some()
    }

    /// The name of the operation that creates it.
    pub fn operation(&self) -> String {
        format!("payment:{}:create", self.id)
    }

    /// The key Stripe knows its creation by.
    pub fn key(&self) -> String {
        format!("payments:payment:{}:create", self.id)
    }

    /// Whether its buyer comes back to Checkout's page of it, which needs no account.
    fn is_for_guests(&self) -> bool {
        const PAGES: [&str; 2] = [
            "/checkout/payments/:paymentId",
            "/checkout/payments/{paymentId}",
        ];
        let page = self.asked.page.as_deref();
        self.buyer.is_guest || !self.is_new_card() && page.is_some_and(|page| PAGES.contains(&page))
    }

    fn area(&self) -> &'static str {
        if self.is_for_guests() {
            "guest"
        } else {
            "account"
        }
    }

    /// Its first event, as the `RecordPaymentCreation` of `domain.ts` writes it. What a new card or an agent pays with
    /// is not in it, so nobody can send that again.
    fn payload(&self, names: &Names) -> Value {
        let (asked, parts, quote) = (self.asked, &self.parts, &self.quote);
        let (branch, key) = (self.branch(), self.key());
        let is_sent_again = branch.repeatable();
        let (three_d_secure, reasons) = match &self.authentication {
            Some((three_d_secure, reasons)) => (Some(three_d_secure), &**reasons),
            None => (None, &[][..]),
        };
        let mut payload = json!({
            "paymentId": self.id,
            "buyerAccountId": self.account,
            "orderIds": asked.orders,
            "amount": quote["total_amount"],
            "balanceCreditAmount": money::amount(0),
            "processorAmount": money::amount(self.amount),
            "marketplaceSalesFeeAmount": money::amount(parts.sales_fee),
            "authenticityFeeAmount": money::amount(parts.authenticity_fee),
            "marketplaceCheckoutFeeAmount": quote["marketplace_checkout_fee_amount"],
            "marketplaceCheckoutFeePolicyVersion": quote["policy_version"],
            "marketplaceCheckoutFeeQuoteFingerprint": quote["quote_fingerprint"],
            "paymentMethodCategory": asked.method,
            "savedCheckoutInstrumentId": self.saved.as_ref().map(|saved| &saved.id),
            "sellerNetAmount": money::amount(parts.seller_net),
            "sellerPayoutAmount": money::amount(parts.seller_payout),
            "sellerPayouts": parts.payouts,
            "orderRefundCaps": parts.refund_caps,
        });
        let attempt = json!({
            "currencyCode": asked.currency,
            "processorName": "stripe",
            "sourceContext": asked.source.context,
            "sourceReferenceId": asked.source.reference,
            "threeDSecureRequest": three_d_secure,
            "threeDSecureReasonCodes": reasons,
            "createdAt": self.at,
            "branch": branch.as_str(),
            "operationKey": self.operation(),
            "idempotencyKey": key,
            "wireKey": key,
            "providerRequestedAt": now(),
            "window": null,
            "journalDeadline": null,
            "providerRequestDigest": null,
            "recipe": is_sent_again.then(|| self.recipe(names)),
        });
        if let (Some(payload), Value::Object(attempt)) = (payload.as_object_mut(), attempt) {
            payload.extend(attempt);
        }
        payload
    }

    /// `PaymentCreationRecipe`: what the request is written from again.
    fn recipe(&self, names: &Names) -> Value {
        let saved = self.saved.as_ref().map(|saved| {
            json!({
                "instrumentId": saved.id,
                "providerCustomerReference": saved.customer,
                "providerReference": saved.reference,
                "confirmationExperience": saved.confirmation,
                "consentId": saved.consent,
                "agentGrantId": saved.grant,
            })
        });
        json!({
            "returnTarget": self.area(),
            "publicOrigin": names.origin,
            "providerCustomerReference": names.customer,
            "saveConsentId": names.consent,
            "ipCollected": self.buyer.has_address,
            "userAgentCollected": self.buyer.has_agent,
            "savedInstrument": saved,
            "marketplaceRiskMetadata": self.parts.risk,
        })
    }

    /// Writes the request that is sent once, with what is used once.
    pub fn request<T>(&self, names: &Names, write: impl FnOnce(&NewPayment<'_>) -> T) -> T {
        let orders: Vec<&str> = self.asked.orders.iter().map(String::as_str).collect();
        let origin = names.origin.as_deref();
        let return_url = origin.map(|origin| replay::return_url(origin, self.area(), &self.id));
        let risk = self.parts.risk.iter();
        let risk: Vec<(&str, String)> = risk
            .map(|(name, value)| {
                let told = value.as_str().map(str::to_owned);
                (name.as_str(), told.unwrap_or_else(|| js::stringify(value)))
            })
            .collect();
        let risk: Vec<(&str, &str)> = risk.iter().map(|(name, told)| (*name, &**told)).collect();
        let customer = names.customer.as_deref();
        write(&NewPayment {
            payment_id: &self.id,
            buyer_account_id: self.account,
            order_ids: &orders,
            amount: self.amount,
            currency: &self.asked.currency,
            method: self.asked.method,
            description: &replay::description(&orders),
            return_url: return_url.as_deref(),
            customer,
            ip_collected: self.buyer.has_address,
            user_agent_collected: self.buyer.has_agent,
            three_d_secure: self
                .authentication
                .as_ref()
                .map(|(asked, reasons)| (*asked, &**reasons)),
            risk: &risk,
            saved: None,
            consent: names
                .consent
                .as_deref()
                .filter(|_| customer.is_some())
                .map(|consent| (consent, CONSENT)),
        })
    }
}

/// The first event of a payment before it is stored. Only what it says is read.
fn first(payload: Value) -> Fact {
    Fact {
        id: String::new(),
        stream: String::new(),
        version: 1,
        position: 0,
        kind: RECORDED.to_owned(),
        payload,
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    }
}

/// The request that the first event of a payment tells, with its digest.
fn repeatable(payload: &Value) -> Result<(Request, String), Halt> {
    let payment = Payment::read(&[first(payload.clone())]);
    let payment = payment.map_err(|reason| Halt::Failed(reason.words.into()))?;
    let request = payment.as_ref().and_then(replay::request);
    let request = request
        .ok_or_else(|| Halt::Failed("no request can be written for a new payment".into()))?;
    let digest = replay::digest(&request);
    Ok((request, digest))
}

/// What is recorded and what is sent.
struct Draft {
    names: Names,
    payload: Value,
    way: Way,
}
impl Starter<'_> {
    /// The orders as they are stored, and what they cost together (`loadOrdersForNewPayment`, `sumOrderAmounts`).
    pub(super) async fn payable(&self, asked: &Asked) -> Result<(Vec<Row>, i64), Halt> {
        let ids: Vec<&str> = asked.orders.iter().map(String::as_str).collect();
        let of = [Bind::Text(self.account()), Bind::Texts(&ids)];
        let orders = all(self.db, ORDERS, &of).await?;
        checkout::eligible(&orders, &ids)?;
        for order in &orders {
            let until = order.get("payment_deadline_at").and_then(Value::as_str);
            let Some(until) = until.filter(|until| !until.is_empty()) else {
                continue;
            };
            // A time that is none is never still to come.
            let is_in_time = matches!(time::parse(until), Parsed::Ms(until) if now_ms() < until);
            // An earlier payment can have moved the time, which only Ordering knows.
            if !is_in_time && self.of_order(text(order, "order_id")?).await?.is_empty() {
                return Err(refused(TOO_LATE));
            }
        }
        let amount = checkout::sum(&orders)?;
        Ok((orders, amount))
    }

    /// What the payment is made of. Nothing is stored yet.
    pub(super) async fn quoted<'a>(
        &'a self,
        asked: &'a Asked,
        buyer: &'a Buyer,
        orders: &[Row],
        amount: i64,
    ) -> Result<New<'a>, Halt> {
        let (policy, _) = fees::in_force(self.terms).await?;
        let quote = fees::quote(&policy, asked.method, amount)?;
        if quote["quote_fingerprint"].as_str() != asked.fingerprint.as_deref() {
            return Err(Halt::Stale(quote));
        }
        let cents = |column: &str| quote[column].as_str().and_then(money::cents);
        let amount = cents("processor_amount").ok_or_else(unread)?;
        let fee = cents("marketplace_checkout_fee_amount").ok_or_else(unread)?;
        let saved = self.saved(asked).await?;
        let concerns = reads::in_force(self.db, Authentication).await?;
        let concerns = concerns.ok().as_ref().and_then(Concerns::of);
        let concerns = concerns.ok_or_else(|| Halt::Rule(POLICY_INVALID, POLICY_INVALID.into()))?;
        let parts = Parts::of(orders, fee, concerns)?;
        let risk = self.risk().await?;
        let is_by_card = asked.method == fees::CARD;
        Ok(New {
            id: create_id("pay"),
            asked,
            buyer,
            account: self.account(),
            quote,
            amount,
            saves: asked.saves && saved.is_none() && asked.granted.is_none(),
            saved,
            authentication: parts.authentication(is_by_card, amount, concerns, risk),
            parts,
            at: now(),
        })
    }

    /// The saved method it is to be paid with, unless its card was declined too often.
    async fn saved(&self, asked: &Asked) -> Result<Option<Saved>, Halt> {
        let Some(id) = &asked.saved else {
            return Ok(None);
        };
        let of = [Bind::Text(self.account()), Bind::Text(id)];
        let found = all(self.db, SAVED, &of).await?;
        let row = found.first().ok_or_else(|| refused(NOT_FOUND))?;
        let saved = Saved::of(row, asked.method)?;
        if let Some(card) = row.get("provider_fingerprint").and_then(Value::as_str) {
            match declines::check(self.db, card, self.declines).await {
                Ok(None) => {}
                Ok(Some(seconds)) => return Err(Halt::Limited(seconds)),
                Err(error) => {
                    tracing::error!(%error, "How often a card was declined is not known.");
                    return Err(Halt::NoLimit);
                }
            }
        }
        Ok(Some(saved))
    }

    async fn risk(&self) -> Result<Risk, Halt> {
        let of = [
            Bind::Text(self.account()),
            Bind::Text(NAME),
            Bind::Text(RISKS),
            Bind::Texts(&RISK_CHECKPOINTS),
        ];
        let found = all(self.db, RISK, &of).await?;
        let row = found.first().ok_or_else(unread)?;
        let is = |column: &str| row.get(column).and_then(Value::as_bool).ok_or_else(unread);
        Ok(Risk {
            has_fraud: is("has_fraud")?,
            is_in_review: is("is_in_review")?,
            is_held: is("is_held")?,
            is_incomplete: is("is_incomplete")?,
        })
    }

    /// False when another payment has the source or the orders.
    pub(super) async fn reserve(&self, new: &New<'_>) -> Result<bool, Halt> {
        let (set, orders) = (new.asked.set(), json!(new.asked.orders).to_string());
        let source = &new.asked.source;
        let of: [Param<'_>; 7] = [
            (&new.id, Type::TEXT),
            (&new.account, Type::TEXT),
            (&set, Type::TEXT),
            (&orders, Type::TEXT),
            (&source.context, Type::TEXT),
            (&source.reference, Type::TEXT),
            (&new.at, Type::TEXT),
        ];
        let mut db = self.db.session().await?;
        Ok(db.execute(RESERVE, &of).await? > 0)
    }

    /// Records a payment whose orders are reserved, and has Stripe make it.
    pub(super) async fn make(&self, new: &New<'_>) -> Result<(), Halt> {
        let draft = match self.draft(new).await {
            Ok(draft) => draft,
            Err(halt) => {
                // Stripe was asked for no payment, so another one can be started for the orders.
                self.give_up(&new.id).await?;
                return Err(halt);
            }
        };
        let owner = create_id("claim");
        // When nobody knows whether it was recorded, nobody may send it or give its orders back either.
        match self.record(new, &draft.payload, &owner).await {
            Ok(true) => {}
            Ok(false) => return Err(unknown(new.is_new_card())),
            Err(halt) => {
                tracing::error!(why = ?halt, payment_id = %new.id, "Whether a new payment was recorded is not known.");
                return Err(unknown(new.is_new_card()));
            }
        }
        let work = Work {
            starter: self,
            new,
            names: &draft.names,
            owner,
        };
        work.run(&draft.way).await
    }

    /// `failUnsentReservation`
    async fn give_up(&self, id: &str) -> Result<(), Halt> {
        let mut db = self.db.session().await?;
        db.begin().await?;
        keeping::lock(&mut db, &format!("payment:{id}")).await?;
        let own: [Param<'_>; 1] = [(&id, Type::TEXT)];
        let reserved = db.query(RESERVED, &own).await?;
        let status: Option<&str> = reserved.first().map(|row| column(row, 0)).transpose()?;
        if status == Some("active") && Held::read(&mut db, id).await?.is_none() {
            db.execute(GIVE_UP, &own).await?;
        }
        Ok(db.commit().await?)
    }

    async fn draft(&self, new: &New<'_>) -> Result<Draft, Halt> {
        let mut names = Names::default();
        if !new.buyer.is_guest || new.saves {
            let customer = setups::customer(self.db, self.stripe, self.control, self.account());
            names.customer = Some(customer.await.map_err(|stop| match stop {
                changes::Stop::Unconfirmed(why) => Halt::Failed(why),
                // A proof began since this request looked.
                _ => Halt::Left,
            })?);
        }
        names.origin = origin(&new.buyer.site)?;
        names.consent = new.saves.then(|| create_id("consent"));
        let mut payload = new.payload(&names);
        let way = match (&new.asked.granted, &new.asked.token) {
            (Some(granted), _) => {
                Way::Granted(new.request(&names, |payment| payment.with_grant(granted)))
            }
            (None, Some(token)) => Way::Card(token.clone()),
            (None, None) => {
                let (request, digest) = repeatable(&payload)?;
                payload["providerRequestDigest"] = digest.as_str().into();
                Way::Again(request, digest)
            }
        };
        Ok(Draft {
            names,
            payload,
            way,
        })
    }

    /// The payment, what has to be done for it and who does it are stored together, while its orders are still
    /// reserved. False when they are not.
    async fn record(&self, new: &New<'_>, payload: &Value, owner: &str) -> Result<bool, Halt> {
        let mut db = self.db.session().await?;
        db.begin().await?;
        keeping::lock(&mut db, &format!("payment:{}", new.id)).await?;
        let reserved = db.query(RESERVED, &[(&new.id, Type::TEXT)]).await?;
        let status: Option<&str> = reserved.first().map(|row| column(row, 0)).transpose()?;
        if status != Some("active") {
            return Ok(false);
        }
        let recorded = vec![(RECORDED, payload.clone())];
        let stored = held::add(&mut db, &new.id, 0, &self.context, recorded).await?;
        let (operation, kind, key) = (new.operation(), new.branch().operation(), new.key());
        let of: [Param<'_>; 6] = [
            (&operation, Type::TEXT),
            (&kind, Type::TEXT),
            (&new.account, Type::TEXT),
            (&new.id, Type::TEXT),
            (&key, Type::TEXT),
            (&new.at, Type::TEXT),
        ];
        db.execute(OPERATE, &of).await?;
        let claim: [Param<'_>; 2] = [(&operation, Type::TEXT), (&owner, Type::TEXT)];
        db.execute(CLAIM, &claim).await?;
        db.commit().await?;
        self.commits.record(NAME, &stored);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::starts::asked::Source;

    fn row(value: Value) -> Row {
        value.as_object().unwrap().clone()
    }

    fn asked() -> Asked {
        Asked {
            orders: vec!["ord_2".into(), "ord_1".into()],
            currency: "usd".into(),
            credit: 0,
            method: "card",
            fingerprint: None,
            saved: None,
            saves: false,
            page: None,
            source: Source {
                context: Some("checkout".into()),
                reference: Some("chk_1".into()),
            },
            token: None,
            granted: None,
        }
    }

    fn buyer() -> Buyer {
        Buyer {
            is_guest: false,
            site: "https://shop.example".into(),
            has_address: true,
            has_agent: false,
        }
    }

    fn new<'a>(asked: &'a Asked, buyer: &'a Buyer, saved: Option<Saved>) -> New<'a> {
        let orders = asked.orders.iter().map(|order| {
            row(json!({
                "order_id": order, "seller_account_id": "acc_seller", "total_amount": "10.00",
                "seller_net_amount": "9.00",
            }))
        });
        let parts = Parts::of(&orders.collect::<Vec<_>>(), 92, USUAL).unwrap();
        New {
            id: "pay_1".into(),
            asked,
            buyer,
            account: "acc_1",
            quote: json!({
                "total_amount": "20.92", "processor_amount": "20.92", "marketplace_checkout_fee_amount": "0.92",
                "policy_version": "v", "quote_fingerprint": "f",
            }),
            amount: 2_092,
            saves: asked.saves,
            saved,
            authentication: parts.authentication(true, 2_092, USUAL, Risk::default()),
            parts,
            at: now(),
        }
    }

    fn saved() -> Row {
        row(json!({
            "instrument_id": "sci_1", "payment_method_category": "card", "provider_customer_reference": "cus_1",
            "provider_reference": "pm_1", "provider_fingerprint": null, "confirmation_experience": "embedded",
            "readiness": "ready", "consent_id": null, "agent_grant_id": "agr_1",
        }))
    }

    fn names() -> Names {
        Names {
            customer: Some("cus_1".into()),
            origin: Some("https://shop.example".into()),
            consent: None,
        }
    }

    #[test]
    fn what_is_recorded_is_what_was_sent() {
        let (asked, buyer) = (asked(), buyer());
        for (saved, branch) in [
            (None, "checkout-session"),
            (Saved::of(&saved(), "card").ok(), "saved"),
        ] {
            let new = new(&asked, &buyer, saved);
            let mut payload = new.payload(&names());
            assert_eq!(payload["branch"], branch);
            assert_eq!(payload["providerRequestDigest"], Value::Null);
            let (request, digest) = repeatable(&payload).unwrap();
            payload["providerRequestDigest"] = digest.as_str().into();
            // The digest itself is no part of what is sent.
            assert!(repeatable(&payload).unwrap() == (request, digest.clone()));
            let payment = Payment::read(&[first(payload)]).unwrap().unwrap();
            assert!(payment.repeatable_until(&digest).is_some());
            assert!(payment.created_by(
                &new.operation(),
                "stripe",
                new.branch().operation(),
                &new.key()
            ));
        }
    }

    #[test]
    fn what_can_be_used_once_is_never_recorded() {
        let mut asked = asked();
        asked.token = Some("ctoken_secret".into());
        let buyer = buyer();
        let told = new(&asked, &buyer, None).payload(&names());
        assert_eq!(told["branch"], "buyer-inline");
        assert_eq!(told["recipe"], Value::Null);
        assert!(!told.to_string().contains("secret"));
        asked.granted = Some("granted_secret".into());
        let new = new(&asked, &buyer, None);
        let told = new.payload(&names());
        assert_eq!(told["branch"], "agentic");
        assert!(!told.to_string().contains("secret"));
        assert!(repeatable(&told).is_err());
        let sent = new.request(&names(), |payment| payment.with_grant("granted_secret"));
        assert!(sent.body.contains("granted_secret"));
    }

    #[test]
    fn a_buyer_comes_back_to_the_page_they_can_open() {
        let area = |is_guest: bool, page: Option<&str>, token: Option<&str>| {
            let mut asked = asked();
            asked.page = page.map(str::to_owned);
            asked.token = token.map(str::to_owned);
            let buyer = Buyer {
                is_guest,
                ..buyer()
            };
            new(&asked, &buyer, None).area()
        };
        assert_eq!(area(false, None, None), "account");
        assert_eq!(area(true, None, Some("ctoken_1")), "guest");
        for page in [
            "/checkout/payments/:paymentId",
            "/checkout/payments/{paymentId}",
        ] {
            assert_eq!(area(false, Some(page), None), "guest");
            assert_eq!(area(false, Some(page), Some("ctoken_1")), "account");
        }
        assert_eq!(
            area(false, Some("/checkout/payments/pay_1"), None),
            "account"
        );
    }

    #[test]
    fn only_a_site_with_an_address_is_told() {
        assert_eq!(origin(" "), Ok(None));
        assert_eq!(
            origin("https://Shop.example:443"),
            Ok(Some("https://shop.example".into()))
        );
        for site in ["https://", "shop.example", "ftp://shop.example"] {
            assert!(matches!(origin(site), Err(Halt::Failed(_))), "{site}");
        }
    }

    #[test]
    fn a_saved_method_is_used_only_while_it_fits() {
        let of = |column: &str, value: Value| {
            let mut row = saved();
            row.insert(column.into(), value);
            Saved::of(&row, "card")
        };
        let own = Saved::of(&saved(), "card").unwrap();
        assert_eq!((own.consent, own.grant.as_deref()), (None, Some("agr_1")));
        for (column, value, words) in [
            ("readiness", json!("removed"), NOT_READY),
            ("provider_customer_reference", json!(" "), NOT_BACKED),
            ("provider_reference", Value::Null, NOT_BACKED),
            ("payment_method_category", json!("bank-account"), NOT_CHOSEN),
        ] {
            assert_eq!(of(column, value), Err(refused(words)), "{column}");
        }
    }

    #[test]
    fn the_policy_at_launch_is_a_valid_one() {
        let launched = Authentication.launch();
        assert_eq!(Concerns::of(&launched), Some(USUAL));
        assert!(Authentication.decode(json!({})).is_err());
    }
}
