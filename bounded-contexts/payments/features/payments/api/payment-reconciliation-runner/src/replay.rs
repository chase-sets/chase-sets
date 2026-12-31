//! The request that asked Stripe to create a payment, written again from what was recorded
//! before it was sent (`paymentCreationInput`).
use crate::{Branch, Object, Payment, text};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::signed_cents;
use chase_sets_stripe::{
    VERSION,
    creation::{NewPayment, Request, Saved},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// `SAVE_PAYMENT_CONSENT_TEXT`.
const CONSENT: &str = "Save this payment method for future Chase Sets checkout and allow Chase Sets to use it for future purchases I approve.";

/// None when no job can write it: not all of it was recorded, or it is of a kind that is
/// sent only once. Whether it is the request that was sent, only its `digest` tells.
pub fn request(payment: &Payment) -> Option<Request> {
    let saved = match payment.branch? {
        Branch::Saved => true,
        Branch::Session => false,
        Branch::Balance | Branch::Agentic | Branch::Inline => return None,
    };
    let recipe = payment.root.get("recipe")?.as_object()?;
    let orders = payment.orders();
    let description = description(&orders);
    let target = text(recipe, "returnTarget").unwrap_or_default();
    let id = payment.id();
    let origin = text(recipe, "publicOrigin");
    let return_url = origin.map(|origin| return_url(origin, target, id));
    let customer = text(recipe, "providerCustomerReference");
    let reasons = payment.root.get("threeDSecureReasonCodes");
    let reasons = reasons.and_then(Value::as_array).into_iter().flatten();
    let reasons: Vec<&str> = reasons.filter_map(Value::as_str).collect();
    let risk = recipe.get("marketplaceRiskMetadata")?.as_object()?;
    let risk = known(risk);
    let risk: Vec<(&str, &str)> = risk.iter().map(|(key, value)| (*key, &**value)).collect();
    let instrument = recipe.get("savedInstrument").and_then(Value::as_object);
    if saved != instrument.is_some_and(|method| text(method, "providerReference").is_some()) {
        return None;
    }
    let consent = text(recipe, "saveConsentId").filter(|_| customer.is_some());
    let request = NewPayment {
        payment_id: id,
        buyer_account_id: payment.buyer(),
        order_ids: &orders,
        amount: signed_cents(payment.field("processorAmount"))?,
        currency: payment.field("currencyCode"),
        method: match payment.field("paymentMethodCategory") {
            "bank-account" => "bank-account",
            _ => "card",
        },
        description: &description,
        return_url: return_url.as_deref(),
        customer,
        ip_collected: recipe.get("ipCollected")?.as_bool()?,
        user_agent_collected: recipe.get("userAgentCollected")?.as_bool()?,
        three_d_secure: text(&payment.root, "threeDSecureRequest").map(|asked| (asked, &*reasons)),
        risk: &risk,
        saved: instrument.map(|method| Saved {
            id: text(method, "instrumentId").unwrap_or_default(),
            reference: text(method, "providerReference"),
            customer: text(method, "providerCustomerReference"),
            confirmation: text(method, "confirmationExperience").unwrap_or_default(),
            category: text(method, "paymentMethodCategory"),
        }),
        consent: consent.map(|consent| (consent, CONSENT)),
    };
    Some(request.request())
}

/// `paymentCreationDescription`.
pub fn description(orders: &[&str]) -> String {
    match orders {
        [order] => format!("Chase Sets order {order}"),
        orders => format!("Chase Sets checkout for {} orders", orders.len()),
    }
}

/// `creationReturnUrl`: where the buyer comes back to, on the pages of `target`.
pub fn return_url(origin: &str, target: &str, id: &str) -> String {
    let area = match target {
        "guest" => "checkout",
        _ => "account",
    };
    format!("{origin}/{area}/payments/{id}")
}

/// What is known of the risk, in the order of its names, each as the text JavaScript
/// writes for it.
fn known(risk: &Object) -> Vec<(&str, String)> {
    let mut known: Vec<_> = risk
        .iter()
        .filter(|(_, value)| !value.is_null())
        .map(|(key, value)| match value {
            Value::String(value) => (key.as_str(), value.clone()),
            value => (key.as_str(), js::stringify(value)),
        })
        .collect();
    known.sort();
    known
}

/// `providerWriteDigest` of a request that creates a payment. It is recorded before the
/// request is first sent, so another request has another.
pub fn digest(request: &Request) -> String {
    let envelope = json!({
        "accountScope": "platform",
        "apiVersion": VERSION,
        "bodyKind": "form",
        "bodyText": request.body,
        "connectedAccountReference": null,
        "endpoint": request.endpoint,
        "method": "POST",
        "target": null,
    });
    let envelope = js::identity(&envelope);
    let digest = Sha256::digest(format!("evidence-window-provider-write/v1\n{envelope}"));
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
