//! How a seller comes to have a payout account at Stripe and is shown Stripe's forms for it: `createPayoutSetupSession`,
//! `createPayoutAccountManagementSession`, `createPayoutNotificationBannerSession` and `refreshProviderReadiness` of
//! `payout-readiness/api/runtime.ts`, and their routes in `route.ts`.
//!
//! Which account at Stripe is a seller's is decided by their own record alone, and what Stripe calls it is stored
//! before anything else is asked about it. The one that is made for a seller has one key at Stripe, whoever asks for it
//! and however often. No connection to the database waits for Stripe.

use crate::{
    Stop, account, milliseconds,
    readiness::Readiness,
    refused,
    setup::{Seller, Trouble, is_sellers, own},
    signals::Signal,
};
use chase_sets_api_mounts::{Acting, Answer, proofs};
use chase_sets_event_store::{Pool, create_id, now};
use chase_sets_projection_runner::js;
use chase_sets_stripe::{
    Error,
    onboarding::{Component, Session},
};
use http::StatusCode;
use serde_json::{Value, json};

const UNAVAILABLE: &str = "Payout setup isn't available right now. Try again later, and contact support if it keeps happening.";
const CHANGED: &str = "Payout setup changed while refreshing. Please restart payout setup.";
const SIGN_IN: &str = "Confirm it is you before managing payout account details.";
const NOTHING_TO_MANAGE: &str =
    "Payout setup must be started before managing payout account details.";
const NOTHING_TO_SHOW: &str = "Payout setup must be started before showing payout notifications.";

/// `accountManagementRecentAuthMaxAgeMinutes`
const RECENT_MINUTES: f64 = 15.0;

/// What a seller asks for with a body.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Asked {
    /// Where they are reached now.
    email: Option<String>,
    /// The account at Stripe that their page knows.
    known: Option<String>,
}

impl Asked {
    /// `email` is the seller's own address, which counts before one in the body.
    pub fn read(body: &Value, email: Option<String>, is_a_refresh: bool) -> Result<Self, Stop> {
        let nothing = |name: &str| {
            let told = format!("Cannot read properties of null (reading '{name}')");
            Err(refused(&told))
        };
        if body.is_null() && email.is_none() {
            return nothing("contactEmail");
        }
        if body.is_null() && is_a_refresh {
            return nothing("providerReference");
        }
        let text = |name: &str| body.get(name)?.as_str().map(str::to_owned);
        Ok(Self {
            email: email.or_else(|| text("contactEmail")),
            known: is_a_refresh.then(|| text("providerReference")).flatten(),
        })
    }

    fn known(&self) -> Option<&str> {
        let known = self.known.as_deref().map(js::trim);
        known.filter(|known| !known.is_empty())
    }
}

/// `sellerSetupError`: what a seller hears of whatever they cannot mend.
fn untold(trouble: Trouble) -> Stop {
    refused(match trouble {
        Trouble::Moved => CHANGED,
        _ => UNAVAILABLE,
    })
}

/// Somebody who has Stripe's forms shown to them.
pub struct Applicant<'a> {
    pub seller: Seller<'a>,
    /// Where proofs of the payment provider are registered.
    pub control: Option<&'a Pool>,
}

impl Applicant<'_> {
    /// Whether only the TypeScript API may show a form now.
    pub async fn is_proving(&self) -> bool {
        match proofs::is_open(self.seller.stripe.is_live(), self.control).await {
            Ok(is_open) => is_open,
            Err(error) => {
                tracing::warn!(%error, "Whether a proof of the payment provider is under way is not known.");
                true
            }
        }
    }

    /// The key of something that is asked of Stripe about the seller's account.
    fn key(&self, what: &str) -> String {
        format!("settlement:payout-account:{}{what}", self.seller.account)
    }

    /// The account at Stripe that is on record, or one that is made for the seller, as it is now.
    async fn account(
        &self,
        recorded: Option<&str>,
        email: Option<&str>,
    ) -> Result<account::Account, Trouble> {
        let seller = &self.seller;
        if let Some(reference) = recorded {
            return seller.ask(reference).await;
        }
        let email = email.map(js::trim).filter(|email| !email.is_empty());
        let key = self.key("");
        let made = seller.stripe.open_account(seller.account, email, &key);
        let told = seller.ask(&made.await?).await?;
        let key = self.key(":manual-payouts");
        seller
            .stripe
            .pay_out_on_demand(&told.reference, &key)
            .await?;
        Ok(told)
    }

    /// A form for the account `reference`, and how the account is.
    async fn show(
        &self,
        reference: &str,
        component: Component,
        key: &str,
    ) -> Result<(account::Account, Value), Trouble> {
        let (stripe, account) = (self.seller.stripe, self.seller.account);
        let told = self.seller.ask(reference).await?;
        if told.owner.as_ref().is_some_and(|owner| owner != account) {
            return Err(Trouble::Owner);
        }
        let is_known_here = component != Component::Banner && told.is_asked_here();
        // A proof may have begun after this request did.
        if self.is_proving().await {
            return Err(Trouble::Other);
        }
        let session = stripe.show(reference, component, is_known_here, key);
        let shown = shown(&session.await?, reference, component)?;
        Ok((told, shown))
    }

    /// `POST /payout-setup/embedded-session`
    pub async fn begin(&self, asked: &Asked) -> Result<Answer, Stop> {
        let account = Some(self.seller.account);
        match self.begun(asked.email.as_deref()).await {
            Ok((mut shown, readiness)) => {
                let status = readiness.get("status").as_str();
                Signal::SetupShown.record_with(account, None, status);
                shown["readiness"] = readiness.decided();
                Ok(Answer::new(StatusCode::CREATED, shown))
            }
            Err(trouble) => {
                Signal::SetupNotShown.record(account, Some(&trouble.category()));
                Err(refused(UNAVAILABLE))
            }
        }
    }

    async fn begun(&self, email: Option<&str>) -> Result<(Value, Readiness), Trouble> {
        let seller = &self.seller;
        let own = own(seller.db, seller.account).await?;
        let recorded = own.named_account();
        let first = self.account(recorded, email).await?;
        is_sellers(&first, seller.account, recorded)?;
        let reference = &*first.reference;
        seller.keep(&first, reference, &own, email).await?;

        let key = self.key(&format!(":embedded-setup:{}", create_id("setup")));
        if self.is_proving().await {
            return Err(Trouble::Other);
        }
        if let Some(email) = email.map(js::trim).filter(|email| !email.is_empty()) {
            let key = format!("{key}:contact-email");
            seller
                .stripe
                .set_contact_email(reference, email, &key)
                .await?;
        }
        let (told, shown) = self.show(reference, Component::Onboarding, &key).await?;
        is_sellers(&told, seller.account, Some(reference))?;
        let readiness = seller.keep(&told, reference, &own, email).await?;
        Ok((shown, readiness))
    }

    /// `POST /payout-setup/refresh`
    pub async fn refresh(&self, asked: &Asked) -> Result<Answer, Stop> {
        let told = self.seller.counted(self.refreshed(asked).await);
        Ok(Answer::ok(told.map_err(untold)?.decided()))
    }

    async fn refreshed(&self, asked: &Asked) -> Result<Readiness, Trouble> {
        let seller = &self.seller;
        let own = own(seller.db, seller.account).await?;
        let recorded = own.provider_account();
        // What a page knows can only confirm it.
        let is_another = |recorded: &str| asked.known().is_some_and(|known| known != recorded);
        if recorded.is_some_and(is_another) {
            return Err(Trouble::Moved);
        }
        let email = asked.email.as_deref();
        let told = self.account(recorded, email).await?;
        if recorded.is_some_and(|recorded| recorded != told.reference) {
            return Err(Trouble::Moved);
        }
        is_sellers(&told, seller.account, recorded)?;
        seller.keep(&told, &told.reference, &own, email).await
    }

    /// `POST /payout-setup/account-management-embedded-session`: for whoever signed in lately.
    pub async fn manage(&self, acting: Option<&Acting>) -> Result<Answer, Stop> {
        let account = Some(self.seller.account);
        let fails = |category: &str| Signal::ManagementNotShown.record(account, Some(category));
        let at = milliseconds(&now())?;
        if !acting.is_some_and(|acting| acting.signed_in_within(RECENT_MINUTES, at)) {
            fails("step_up_required");
            let status = StatusCode::BAD_REQUEST;
            return Ok(Answer::error(status, "step_up_required", SIGN_IN));
        }
        let shown = match self.recorded().await {
            Ok(Some(reference)) => {
                let key = self.key(&format!(":embedded-manage:{}", create_id("manage")));
                self.show(&reference, Component::Management, &key).await
            }
            Ok(None) => {
                fails("missing_provider_account");
                return Err(refused(NOTHING_TO_MANAGE));
            }
            Err(trouble) => Err(trouble),
        };
        let (_, shown) = shown.map_err(|trouble| {
            fails(&trouble.category());
            refused(UNAVAILABLE)
        })?;
        Signal::ManagementShown.record(account, None);
        Ok(Answer::new(StatusCode::CREATED, shown))
    }

    /// `POST /payout-setup/notification-banner-session`
    pub async fn notify(&self) -> Result<Answer, Stop> {
        let recorded = self.recorded().await.map_err(untold)?;
        let reference = recorded.ok_or_else(|| refused(NOTHING_TO_SHOW))?;
        let banner = create_id("banner");
        let key = self.key(&format!(":embedded-notification-banner:{banner}"));
        let shown = self.show(&reference, Component::Banner, &key).await;
        let (_, shown) = shown.map_err(|trouble| {
            let category = trouble.category();
            Signal::BannerNotShown.record(Some(self.seller.account), Some(&category));
            refused(UNAVAILABLE)
        })?;
        Ok(Answer::new(StatusCode::CREATED, shown))
    }

    /// What Stripe calls the seller's account, if they have one.
    async fn recorded(&self) -> Result<Option<String>, Trouble> {
        let own = own(self.seller.db, self.seller.account).await?;
        Ok(own.named_account().map(str::to_owned))
    }
}

/// What a page shows the form with.
fn shown(session: &Session, reference: &str, component: Component) -> Result<Value, Trouble> {
    let expires_at = account::expiry(&session.expires_at);
    let name = match component {
        Component::Onboarding => "payout-setup",
        Component::Management => "payout-account-management",
        Component::Banner => "notification-banner",
    };
    Ok(json!({
        "clientSecret": session.client_secret.0,
        "providerReference": reference,
        "expiresAt": expires_at.map_err(|_| Trouble::Stripe(Error::Unreadable))?,
        "components": [name],
    }))
}
