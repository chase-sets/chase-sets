//! What Stripe says of a saved payment method: `retrievePaymentMethod` and `mapSavedPaymentMethod`.
use super::{
    Error, Stripe,
    payments::{attached, reference, text},
};
use serde_json::Value;

/// A payment method as an account sees it (`ProcessorSavedPaymentMethod`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Method {
    pub reference: String,
    pub customer: Option<String>,
    /// The same for the same card, whoever saved it.
    pub fingerprint: Option<String>,
    /// `card` or `bank-account`.
    pub category: &'static str,
    pub label: String,
    /// Whether it still belongs to a customer.
    pub is_attached: bool,
    /// Whether Stripe may show it again.
    pub redisplay: String,
}

/// The kinds that are kept.
const KEPT: [&str; 3] = ["card", "us_bank_account", "link"];

impl Stripe {
    /// The payment method `reference`. None if it is of a kind that is not kept.
    pub async fn method(&self, reference: &str) -> Result<Option<Method>, Error> {
        kept(&self.read(&["payment_methods", reference]).await?)
    }

    /// The payment method that paid the payment intent `reference`, if there is one to keep
    /// (`retrievePaymentIntentPaymentMethod`).
    pub(crate) async fn method_of_intent(&self, intent: &str) -> Result<Option<Method>, Error> {
        let intent = self.read(&["payment_intents", intent]).await?;
        self.method_in(&intent).await
    }

    /// The payment method that the setup intent `reference` saved, once it has succeeded
    /// (`retrieveSetupIntentPaymentMethod`).
    pub(crate) async fn method_of_setup(&self, setup: &str) -> Result<Option<Method>, Error> {
        let setup = self.read(&["setup_intents", setup]).await?;
        if setup["status"] == "succeeded" {
            self.method_in(&setup).await
        } else {
            Ok(None)
        }
    }

    async fn method_in(&self, intent: &Value) -> Result<Option<Method>, Error> {
        match reference(intent, "payment_method")? {
            Some(method) => self.method(method).await,
            None => Ok(None),
        }
    }
}

/// `methodToSave`, of what is known to be set up.
pub(crate) fn kept(method: &Value) -> Result<Option<Method>, Error> {
    let is_kept = method["type"].as_str().is_some_and(|of| KEPT.contains(&of));
    is_kept.then(|| read(method)).transpose()
}

/// `mapSavedPaymentMethod`
pub(crate) fn read(method: &Value) -> Result<Method, Error> {
    let is_attached = attached(method)?;
    let of = method["type"].as_str();
    Ok(Method {
        reference: text(method, "id")?.ok_or(Error::Unreadable)?.to_owned(),
        customer: reference(method, "customer")?.map(str::to_owned),
        fingerprint: match of {
            Some("card") => text(&method["card"], "fingerprint")?.map(str::to_owned),
            _ => None,
        },
        category: match of {
            Some("us_bank_account") => "bank-account",
            _ => "card",
        },
        label: label(method)?,
        is_attached,
        redisplay: match &method["allow_redisplay"] {
            Value::Null => "unspecified".to_owned(),
            Value::String(redisplay) => redisplay.clone(),
            _ => return Err(Error::Unreadable),
        },
    })
}

/// `paymentMethodDisplayLabel`
fn label(method: &Value) -> Result<String, Error> {
    let ending = |name: String, last4: Option<&str>| match last4 {
        Some(last4) => format!("{name} ending in {last4}"),
        None => name,
    };
    if method["type"] == "us_bank_account" {
        let account = &method["us_bank_account"];
        let bank = text(account, "bank_name")?.unwrap_or("Bank account");
        return Ok(ending(bank.to_owned(), text(account, "last4")?));
    }
    if method["type"] == "link" {
        return Ok("Link".to_owned());
    }
    let card = &method["card"];
    let (brand, last4) = (text(card, "brand")?, text(card, "last4")?);
    let wallet = match text(&card["wallet"], "type")? {
        Some("apple_pay") => "Apple Pay",
        Some("google_pay") => "Google Pay",
        _ => {
            return Ok(ending(
                brand.map_or_else(|| "Card".to_owned(), title),
                last4,
            ));
        }
    };
    let dots = "\u{2022}".repeat(4);
    Ok(last4.map_or_else(
        || wallet.to_owned(),
        |last4| format!("{wallet} {dots} {last4}"),
    ))
}

/// `titleCase`
fn title(words: &str) -> String {
    let words = words.split(|c: char| c.is_whitespace() || c == '_' || c == '-');
    let words = words.filter(|word| !word.is_empty()).map(|word| {
        let mut rest = word.chars();
        let first = rest.next().into_iter().flat_map(char::to_uppercase);
        first.chain(rest.as_str().to_lowercase().chars()).collect()
    });
    words.collect::<Vec<String>>().join(" ")
}
