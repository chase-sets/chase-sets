//! The payment that adds money to a balance, by card or from a bank account: `createPaymentSession` for a wallet
//! funding, and `retrieveWalletFundingConfirmation`. It has no Checkout Session, and its buyer confirms it in Stripe's
//! form with the secret of the payment intent.
use super::{Error, Stripe, payments::Hidden, setups::word};

const PURPOSE: &str = "wallet-funding";

/// A payment to create for a wallet funding.
#[derive(Debug, Clone, Copy)]
pub struct NewFunding<'a> {
    pub funding: &'a str,
    pub account: &'a str,
    /// Whether it is taken from a bank account instead of a card.
    pub is_debit: bool,
    /// What the buyer is charged, in cents.
    pub amount: i64,
    /// The saved card or bank account to begin with.
    pub saved: Option<Saved<'a>>,
    pub idempotency_key: &'a str,
}

#[derive(Debug, Clone, Copy)]
pub struct Saved<'a> {
    pub reference: &'a str,
    /// The account's name at Stripe.
    pub customer: Option<&'a str>,
}

/// The payment that was created.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Funding {
    pub reference: String,
    /// What Stripe's form goes on with.
    pub client_secret: Option<Hidden>,
}

impl Stripe {
    /// Creates the payment. After any error it may be there or not.
    pub async fn begin_funding(&self, new: &NewFunding<'_>) -> Result<Funding, Error> {
        let amount = new.amount.to_string();
        // No typed-in bank account, which waits days for small deposits.
        let (kind, category, option) = if new.is_debit {
            let option = (
                "payment_method_options[us_bank_account][verification_method]",
                "instant",
            );
            ("us_bank_account", "bank-account", option)
        } else {
            let option = (
                "payment_method_options[card][request_three_d_secure]",
                "any",
            );
            ("card", "card", option)
        };
        let mut form = vec![
            ("amount", &*amount),
            ("currency", "usd"),
            ("allowed_payment_method_types[0]", kind),
            ("description", "Wallet Funding Payment"),
        ];
        if let Some(saved) = new.saved {
            let customer = saved.customer.map(super::trim);
            let customer = customer.filter(|customer| !customer.is_empty());
            form.extend(customer.map(|customer| ("customer", customer)));
            form.push(("payment_method", saved.reference));
        }
        form.extend([
            ("metadata[payment_id]", new.funding),
            ("metadata[purpose]", PURPOSE),
            ("metadata[buyer_account_id]", new.account),
            ("metadata[order_ids]", ""),
            ("metadata[order_count]", "0"),
            ("metadata[payment_method_category]", category),
            ("metadata[explicit_payment_method_selection]", "true"),
            option,
        ]);
        let made = self.made(&["payment_intents"], &form, new.idempotency_key);
        let (reference, made) = made.await?;
        word(&made["status"])?;
        Ok(Funding {
            reference,
            client_secret: secret(&made)?,
        })
    }

    /// The secret that the payment `reference` of a wallet funding is confirmed with. None when
    /// Stripe answers with another payment.
    pub async fn funding_secret(
        &self,
        funding: &str,
        reference: &str,
    ) -> Result<Option<Hidden>, Error> {
        let intent = self.read(&["payment_intents", reference]).await?;
        let metadata = &intent["metadata"];
        let is_its = intent["id"] == reference
            && metadata["payment_id"] == funding
            && metadata["purpose"] == PURPOSE;
        if is_its { secret(&intent) } else { Ok(None) }
    }
}

fn secret(intent: &serde_json::Value) -> Result<Option<Hidden>, Error> {
    let secret = word(&intent["client_secret"])?;
    Ok(secret.map(|secret| Hidden(secret.to_owned())))
}
