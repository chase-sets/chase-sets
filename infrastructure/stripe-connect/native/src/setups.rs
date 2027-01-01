//! How an account saves a way to pay at Stripe (`createCustomer`, `createSetupSession` for a page that shows Stripe's
//! form, and `retrieveSetupSessionResult`).
use super::{
    Error, Stripe,
    methods::{Method, kept},
    payments::{Hidden, reference, text},
    trim,
};
use serde_json::Value;

/// The setup of a payment method, with what its owner agrees to.
#[derive(Debug, Clone, Copy)]
pub struct NewSetup<'a> {
    pub account: &'a str,
    /// The account's name at Stripe.
    pub customer: &'a str,
    pub consent: &'a str,
    pub consent_text: &'a str,
    pub idempotency_key: &'a str,
}

/// A setup that waits for its owner.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setup {
    pub reference: String,
    /// What Stripe's form goes on with.
    pub client_secret: Option<Hidden>,
    pub status: String,
}

/// How a setup stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Standing {
    pub status: String,
    /// The method it saved, once it has succeeded, if it is of a kind that is kept.
    pub method: Option<Method>,
}

impl Stripe {
    /// Whether money moves here. An account's test mode has a key of its own.
    pub fn is_live(&self) -> bool {
        super::key_kind(&self.key).is_some_and(|kind| kind.is_live)
    }

    /// Makes the customer that an account is at Stripe, and says its name there.
    pub async fn customer(
        &self,
        account: &str,
        name: &str,
        idempotency_key: &str,
    ) -> Result<String, Error> {
        let form = [("name", name), ("metadata[account_id]", account)];
        self.made(&["customers"], &form, idempotency_key)
            .await
            .map(|(id, _)| id)
    }

    /// Begins the setup of a payment method that can be charged later.
    pub async fn begin_setup(&self, setup: &NewSetup<'_>) -> Result<Setup, Error> {
        let form = [
            ("customer", setup.customer),
            ("usage", "off_session"),
            ("allowed_payment_method_types[0]", "card"),
            ("allowed_payment_method_types[1]", "us_bank_account"),
            // A bank account that is typed in would wait days for small deposits.
            (
                "payment_method_options[us_bank_account][verification_method]",
                "instant",
            ),
            ("metadata[account_id]", setup.account),
            ("metadata[setup_reference]", setup.consent),
            ("metadata[saved_payment_consent_id]", setup.consent),
            ("metadata[saved_payment_consent_text]", setup.consent_text),
        ];
        let made = self.made(&["setup_intents"], &form, setup.idempotency_key);
        let (reference, made) = made.await?;
        Ok(Setup {
            reference,
            client_secret: word(&made["client_secret"])?.map(|secret| Hidden(secret.to_owned())),
            status: word(&made["status"])?
                .unwrap_or("requires_payment_method")
                .to_owned(),
        })
    }

    /// How the setup intent or Checkout Session `setup` stands.
    pub async fn setup(&self, setup: &str) -> Result<Standing, Error> {
        if !setup.starts_with("seti_") {
            let session = self.read(&["checkout", "sessions", setup]).await?;
            let intent = reference(&session, "setup_intent")?;
            let status = word(&session["status"])?.unwrap_or("unknown").to_owned();
            let method = match intent {
                Some(intent) => self.method_of_setup(intent).await?,
                None => None,
            };
            return Ok(Standing { status, method });
        }
        let intent = self.read(&["setup_intents", setup]).await?;
        let status = word(&intent["status"])?.unwrap_or("unknown").to_owned();
        let is_over = intent["status"] == "succeeded";
        let known = reference(&intent, "payment_method")?;
        let method = match &intent["payment_method"] {
            // It may be there as a whole.
            whole @ Value::Object(_) if is_over => kept(whole)?,
            Value::Object(_) => None,
            _ => match known.filter(|_| is_over) {
                Some(known) => self.method(known).await?,
                None => None,
            },
        };
        Ok(Standing { status, method })
    }

    /// Has Stripe make something, and what Stripe calls it.
    pub(crate) async fn made(
        &self,
        path: &[&str],
        form: &[(&str, &str)],
        idempotency_key: &str,
    ) -> Result<(String, Value), Error> {
        let request = self.writing(path)?.form(form);
        let made = self
            .send(request.header("Idempotency-Key", idempotency_key))
            .await?;
        text(&made, "id")?.ok_or(Error::Unreadable)?;
        // Its space stays, if it ever has any.
        let id = made["id"].as_str().unwrap_or_default().to_owned();
        Ok((id, made))
    }
}

/// `value?.trim()`: an empty text stays one.
pub(crate) fn word(value: &Value) -> Result<Option<&str>, Error> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(trim(text))),
        _ => Err(Error::Unreadable),
    }
}
