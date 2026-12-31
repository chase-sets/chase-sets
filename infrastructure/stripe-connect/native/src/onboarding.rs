//! How a seller's payout account is made at Stripe, and what lets a seller see Stripe's own forms for it, as
//! `createStripeConnectMoneyMovementGateway` asks for both.
use super::{
    Error, LATE, Stripe,
    accounts::AccountsApi,
    payments::{Hidden, text},
    read,
};
use reqwest::{RequestBuilder, header::CONTENT_TYPE};
use serde_json::Value;

/// Where Stripe keeps whose account it is: `OWNER_METADATA_KEY`.
pub const OWNER: &str = "chase_sets_account_id";

/// Which of its forms Stripe shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Component {
    /// What a seller says of themselves before they are paid.
    Onboarding,
    /// Where they change it.
    Management,
    /// What Stripe still wants to know.
    Banner,
}

impl Component {
    fn name(self) -> &'static str {
        match self {
            Self::Onboarding => "account_onboarding",
            Self::Management => "account_management",
            Self::Banner => BANNER,
        }
    }
}

const BANNER: &str = "notification_banner";

/// What lets a page show Stripe's form for a while.
#[derive(Debug, Clone, PartialEq)]
pub struct Session {
    pub client_secret: Hidden,
    /// Until when, as Stripe wrote it.
    pub expires_at: Value,
}

impl Stripe {
    /// Makes the payout account of `owner`, and says what Stripe calls it. A second one is made for the same owner
    /// once Stripe has forgotten the key, so whoever asks keeps the name.
    pub async fn open_account(
        &self,
        owner: &str,
        email: Option<&str>,
        key: &str,
    ) -> Result<String, Error> {
        let request = match self.accounts {
            AccountsApi::V1 => {
                let owner_is = format!("metadata[{OWNER}]");
                let mut form = vec![("country", "US")];
                form.extend(email.map(|email| ("email", email)));
                form.extend([
                    ("capabilities[transfers][requested]", "true"),
                    ("controller[stripe_dashboard][type]", "none"),
                    ("controller[losses][payments]", "application"),
                    ("controller[fees][payer]", "application"),
                    ("controller[requirement_collection]", "application"),
                    (&owner_is, owner),
                    ("metadata[funds_strategy]", "platform-held-on-demand-payout"),
                ]);
                self.telling(&["v1", "accounts"], &form)?
            }
            AccountsApi::V2 => {
                // In the order the incumbent writes it.
                let email = email.map(|email| format!(r#""contact_email":{},"#, quoted(email)));
                let body = format!(
                    r#"{{{}"identity":{{"country":"US"}},"metadata":{{"{OWNER}":{}}},"configuration":{{"recipient":{{"capabilities":{{"stripe_balance":{{"stripe_transfers":{{"requested":true}}}}}}}}}},"defaults":{{"responsibilities":{{"losses_collector":"application","fees_collector":"application"}}}},"dashboard":"none"}}"#,
                    email.unwrap_or_default(),
                    quoted(owner),
                );
                self.telling_json(&["v2", "core", "accounts"], body)?
            }
        };
        let made = self.send(request.header("Idempotency-Key", key)).await?;
        Ok(text(&made, "id")?.ok_or(Error::Unreadable)?.to_owned())
    }

    /// Has the account `reference` pay out only when it is asked to (`configureOnDemandPayouts`).
    pub async fn pay_out_on_demand(&self, reference: &str, key: &str) -> Result<(), Error> {
        let form = [("payments[payouts][schedule][interval]", "manual")];
        let request = self.telling(&["v1", "balance_settings"], &form)?;
        self.told(request.header("Stripe-Account", reference), key)
            .await
    }

    /// Tells Stripe where the owner of the account `reference` is reached (`updateAccountContactEmail`).
    pub async fn set_contact_email(
        &self,
        reference: &str,
        email: &str,
        key: &str,
    ) -> Result<(), Error> {
        let request = match self.accounts {
            AccountsApi::V1 => self.telling(&["v1", "accounts", reference], &[("email", email)])?,
            AccountsApi::V2 => {
                let body = format!(r#"{{"contact_email":{}}}"#, quoted(email));
                self.telling_json(&["v2", "core", "accounts", reference], body)?
            }
        };
        self.told(request, key).await
    }

    /// Lets a page show a form for the account `reference` (`createEmbeddedAccountSession`). `is_known_here` says that
    /// Chase Sets answers for who the seller is, so that Stripe does not ask them to sign in with it.
    pub async fn show(
        &self,
        reference: &str,
        component: Component,
        is_known_here: bool,
        key: &str,
    ) -> Result<Session, Error> {
        let is_known_here = if is_known_here { "true" } else { "false" };
        let of = |component: &str, part: &str| format!("components[{component}]{part}");
        let known = "[features][disable_stripe_user_authentication]";
        let mut form = vec![
            ("account".to_owned(), reference),
            (of(component.name(), "[enabled]"), "true"),
        ];
        if component != Component::Banner {
            form.extend([
                (of(BANNER, "[enabled]"), "true"),
                (of(BANNER, known), is_known_here),
                (
                    of(component.name(), "[features][external_account_collection]"),
                    "true",
                ),
            ]);
        }
        form.push((of(component.name(), known), is_known_here));
        let form: Vec<_> = form.iter().map(|(name, value)| (&**name, *value)).collect();
        let request = self.telling(&["v1", "account_sessions"], &form)?;
        let session = self.send(request.header("Idempotency-Key", key)).await?;
        text(&session, "client_secret")?.ok_or(Error::Unreadable)?;
        Ok(Session {
            // Its space stays, if it ever has any.
            client_secret: Hidden(session["client_secret"].as_str().unwrap_or_default().into()),
            expires_at: session["expires_at"].clone(),
        })
    }

    fn telling(&self, path: &[&str], form: &[(&str, &str)]) -> Result<RequestBuilder, Error> {
        Ok(self.client.post(self.address(path)?).form(form))
    }

    fn telling_json(&self, path: &[&str], body: String) -> Result<RequestBuilder, Error> {
        let request = self.client.post(self.address(path)?);
        Ok(request.header(CONTENT_TYPE, "application/json").body(body))
    }

    /// Has Stripe do what it says nothing of but that it did. Only a reply that did not end in time is a failure then.
    async fn told(&self, request: RequestBuilder, key: &str) -> Result<(), Error> {
        let reply = self.ask(request.header("Idempotency-Key", key)).await?;
        if !reply.status().is_success() {
            return Err(Error::Refused(reply.status().as_u16()));
        }
        match read(reply).await {
            Err(fault) if fault.class == LATE => Err(fault.error),
            _ => Ok(()),
        }
    }
}

/// A text as JSON has it.
fn quoted(text: &str) -> String {
    Value::from(text).to_string()
}
