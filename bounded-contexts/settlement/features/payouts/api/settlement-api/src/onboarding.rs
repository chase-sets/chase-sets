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
    reported::Books,
    setup::{Question, Seller, Trouble, is_sellers, own},
    signals::Signal,
};
use chase_sets_api_mounts::{Acting, Answer};
use chase_sets_event_store::{create_id, now};
use chase_sets_projection_runner::js;
use chase_sets_stripe::{
    Error,
    accounts::AccountsApi,
    onboarding::{Component, Session},
    payments::Hidden,
};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const UNAVAILABLE: &str = "Payout setup isn't available right now. Try again later, and contact support if it keeps happening.";
const CHANGED: &str = "Payout setup changed while refreshing. Please restart payout setup.";
const SIGN_IN: &str = "Confirm it is you before managing payout account details.";
const NOTHING_TO_MANAGE: &str =
    "Payout setup must be started before managing payout account details.";
const NOTHING_TO_SHOW: &str = "Payout setup must be started before showing payout notifications.";

const CUT_SHORT: &str = "provider_account_lookup_incomplete";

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

    /// What an agent says for a seller, which is all that is known of them.
    pub fn by_an_agent(email: Option<String>, known: Option<String>) -> Self {
        Self { email, known }
    }

    fn known(&self) -> Option<&str> {
        let known = self.known.as_deref().map(js::trim);
        known.filter(|known| !known.is_empty())
    }
}

/// `sellerSetupError`: what a seller hears of whatever they cannot mend.
pub fn words(trouble: &Trouble) -> &'static str {
    match trouble {
        Trouble::Moved => CHANGED,
        _ => UNAVAILABLE,
    }
}

/// The key of something that is asked of Stripe about an account.
fn key(account: &str, what: &str) -> String {
    format!("settlement:payout-account:{account}{what}")
}

/// When a typed ULID was made, in milliseconds since 1970: `typedUlidTime`. None for any other id.
fn made_at(id: &str) -> Option<i64> {
    const LETTERS: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let (_, ulid) = id.split_once('_')?;
    if ulid.len() != 26 || ulid.as_bytes()[0] > b'7' {
        return None;
    }
    let digits = ulid.chars().map(|letter| LETTERS.find(letter));
    let digits = digits.collect::<Option<Vec<_>>>()?;
    let time = digits[..10].iter();
    Some(time.fold(0, |time, digit| time * 32 + *digit as i64))
}

const HOUR: i64 = 60 * 60 * 1000;

/// Whether Stripe surely still knows the key by which it made an account for a seller who is here since `since`:
/// `CREATION_KEY_KEPT_MS`. No account at Stripe is older than its seller here.
fn is_key_known(since: Option<i64>, now: i64, api: AccountsApi) -> bool {
    let kept = match api {
        AccountsApi::V1 => 23 * HOUR,
        AccountsApi::V2 => 29 * 24 * HOUR,
    };
    since.is_some_and(|since| (now - since).abs() < kept)
}

impl Books<'_> {
    /// `ensurePayoutAccount`: the account at Stripe of a seller who has none on record, as it is now. That is the one
    /// that was made for them before, or a new one.
    pub async fn open(
        &self,
        account: &str,
        email: Option<&str>,
    ) -> Result<account::Account, Trouble> {
        let told = self.only(account, email).await?;
        let key = key(account, ":manual-payouts");
        self.stripe.pay_out_on_demand(&told.reference, &key).await?;
        Ok(told)
    }

    /// `ensureOneAccount`: while Stripe knows the key, that alone keeps a second one away. After that the accounts it
    /// has are read first, for as long as a seller can wait, and one is made even if there was more to read.
    async fn only(&self, account: &str, email: Option<&str>) -> Result<account::Account, Trouble> {
        let since = made_at(account);
        let now = milliseconds(&now())?;
        if !is_key_known(since, now, self.stripe.accounts()) {
            let (found, is_whole) = self.found(account, since).await?;
            if let Some(found) = found {
                return Ok(found);
            }
            if !is_whole {
                Signal::AccountsCutShort.record(Some(account), Some(CUT_SHORT));
            }
            return self.make(account, email).await;
        }
        match self.make(account, email).await {
            // Stripe also refuses when the account was made for another address.
            Err(refused @ Trouble::Stripe(Error::Refused(_))) => {
                match self.found(account, since).await {
                    Ok((Some(found), _)) => Ok(found),
                    Err(unclear @ (Trouble::Owner | Trouble::Unclear)) => Err(unclear),
                    _ => Err(refused),
                }
            }
            made => made,
        }
    }

    async fn make(&self, account: &str, email: Option<&str>) -> Result<account::Account, Trouble> {
        let email = email.map(js::trim).filter(|email| !email.is_empty());
        let key = key(account, "");
        let made = self.stripe.open_account(account, email, &key).await?;
        self.look(&made).await
    }

    /// `findOwnersAccount`: the open account at Stripe that names the seller, and whether every account was looked at.
    async fn found(
        &self,
        account: &str,
        since: Option<i64>,
    ) -> Result<(Option<account::Account>, bool), Trouble> {
        let owned = self.stripe.accounts_of(account, since).await?;
        let owned = owned.ok_or(Trouble::Unclear)?;
        let mut open = Vec::new();
        for reference in &owned.references {
            let answer = self.stripe.account(reference).await?;
            let answer = answer.ok_or(Trouble::Unsaid)?;
            if answer["closed"] != true && answer["deleted"] != true {
                open.push(answer);
            }
        }
        let found = match open.as_slice() {
            [] => None,
            [one] => Some(self.read(one)?),
            _ => return Err(Trouble::Unclear),
        };
        // The list only led here. What is stored has to say itself whose it is.
        if found
            .as_ref()
            .is_some_and(|found| found.owner.as_deref() != Some(account))
        {
            return Err(Trouble::Owner);
        }
        Ok((found, owned.is_whole))
    }
}

/// Where Stripe's own page goes on to, and what keeps it one page however often it is asked for.
pub struct Onward<'a> {
    /// When the seller is done.
    pub back: &'a str,
    /// When the page is opened too late.
    pub again: &'a str,
    pub key: &'a str,
}

/// Stripe's own page for a payout account.
pub struct Opened {
    pub reference: String,
    pub url: Hidden,
    pub expires_at: Value,
    pub readiness: Readiness,
}

/// Somebody who has Stripe's forms shown to them.
pub struct Applicant<'a> {
    pub seller: Seller<'a>,
}

impl Applicant<'_> {
    /// The key of something that is asked of Stripe about the seller's account.
    fn key(&self, what: &str) -> String {
        key(self.seller.account, what)
    }

    /// A form for the account `reference`, and how the account is.
    async fn show(
        &self,
        reference: &str,
        component: Component,
        key: &str,
    ) -> Result<(account::Account, Value), Trouble> {
        let (books, account) = (&self.seller.books, self.seller.account);
        let told = books.look(reference).await?;
        if told.owner.as_ref().is_some_and(|owner| owner != account) {
            return Err(Trouble::Owner);
        }
        let is_known_here = component != Component::Banner && told.is_asked_here();
        let session = books.stripe.show(reference, component, is_known_here, key);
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
        let Seller { account, books } = &self.seller;
        let own = own(books.db, account).await?;
        let question = Question {
            account,
            recorded: own.named_account(),
            email,
            is_exact: false,
        };
        let first = books.record(question, None).await?;
        let reference = &*first.told.reference;

        let key = self.key(&format!(":embedded-setup:{}", create_id("setup")));
        if let Some(email) = email.map(js::trim).filter(|email| !email.is_empty()) {
            let key = format!("{key}:contact-email");
            books
                .stripe
                .set_contact_email(reference, email, &key)
                .await?;
        }
        let (mut told, shown) = self.show(reference, Component::Onboarding, &key).await?;
        is_sellers(&told, account, Some(reference))?;
        told.reference = reference.to_owned();
        // It was said after the first was stored. If anything else was since, Stripe is asked again, without a new form.
        let question = Question {
            recorded: Some(reference),
            ..question
        };
        let known = Some((first.version, told));
        Ok((shown, books.record(question, known).await?.readiness))
    }

    /// `POST /payout-setup/refresh`
    pub async fn refresh(&self, asked: &Asked) -> Result<Answer, Stop> {
        let readiness = self.looked_at(asked).await;
        let readiness = readiness.map_err(|trouble| refused(words(&trouble)))?;
        Ok(Answer::ok(readiness.decided()))
    }

    /// How the payout account is now.
    pub async fn looked_at(&self, asked: &Asked) -> Result<Readiness, Trouble> {
        self.seller.counted(self.refreshed(asked).await)
    }

    /// `createHostedPayoutSetupLink`: Stripe's own page, for whoever cannot be shown a form here.
    pub async fn open_page(&self, asked: &Asked, onward: &Onward<'_>) -> Result<Opened, Trouble> {
        let account = Some(self.seller.account);
        let opened = self.opened(asked.email.as_deref(), onward).await;
        match &opened {
            Ok(opened) => {
                let status = opened.readiness.get("status").as_str();
                Signal::PageShown.record_with(account, None, status);
            }
            Err(trouble) => Signal::PageNotShown.record(account, Some(&trouble.category())),
        }
        opened
    }

    async fn opened(&self, email: Option<&str>, onward: &Onward<'_>) -> Result<Opened, Trouble> {
        let Seller { account, books } = &self.seller;
        let own = own(books.db, account).await?;
        let question = Question {
            account,
            recorded: own.named_account(),
            email,
            is_exact: false,
        };
        let first = books.record(question, None).await?;
        let reference = &*first.told.reference;

        // A caller's own key never goes to Stripe, which has one set of them for every seller.
        let digest = Sha256::digest(onward.key);
        let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        let key = self.key(&format!(":hosted-setup:{digest}"));
        if let Some(email) = email.map(js::trim).filter(|email| !email.is_empty()) {
            let key = format!("{key}:contact-email");
            books
                .stripe
                .set_contact_email(reference, email, &key)
                .await?;
        }
        let mut told = books.look(reference).await?;
        if told.owner.as_ref().is_some_and(|owner| owner != account) {
            return Err(Trouble::Owner);
        }
        let link = books
            .stripe
            .link(reference, onward.back, onward.again, &key);
        let link = link.await?;
        let expires_at = account::expiry(&link.expires_at);
        let expires_at = expires_at.map_err(|_| Trouble::Stripe(Error::Unreadable))?;
        is_sellers(&told, account, Some(reference))?;
        told.reference = reference.to_owned();
        let question = Question {
            recorded: Some(reference),
            ..question
        };
        let known = Some((first.version, told));
        Ok(Opened {
            reference: reference.to_owned(),
            url: link.url,
            expires_at: json!(expires_at),
            readiness: books.record(question, known).await?.readiness,
        })
    }

    async fn refreshed(&self, asked: &Asked) -> Result<Readiness, Trouble> {
        let Seller { account, books } = &self.seller;
        let own = own(books.db, account).await?;
        let recorded = own.provider_account();
        // What a page knows can only confirm it.
        let is_another = |recorded: &str| asked.known().is_some_and(|known| known != recorded);
        if recorded.is_some_and(is_another) {
            return Err(Trouble::Moved);
        }
        let question = Question {
            account,
            recorded,
            email: asked.email.as_deref(),
            is_exact: true,
        };
        Ok(books.record(question, None).await?.readiness)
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
        let failed = |trouble: Trouble| {
            let category = trouble.category();
            Signal::BannerNotShown.record(Some(self.seller.account), Some(&category));
            refused(UNAVAILABLE)
        };
        let recorded = self.recorded().await.map_err(failed)?;
        let reference = recorded.ok_or_else(|| refused(NOTHING_TO_SHOW))?;
        let banner = create_id("banner");
        let key = self.key(&format!(":embedded-notification-banner:{banner}"));
        let shown = self.show(&reference, Component::Banner, &key).await;
        let (_, shown) = shown.map_err(failed)?;
        Ok(Answer::new(StatusCode::CREATED, shown))
    }

    /// What Stripe calls the seller's account, if they have one.
    async fn recorded(&self) -> Result<Option<String>, Trouble> {
        let own = own(self.seller.books.db, self.seller.account).await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_id_tells_when_it_was_made() {
        assert_eq!(
            made_at("acc_01ARZ3NDEKTSV4RRFFQ69G5FAV"),
            Some(1_469_922_850_259)
        );
        let last = format!("acc_7{}", "Z".repeat(25));
        assert_eq!(made_at(&last), Some((1 << 48) - 1));
        for id in [
            "acc_owner",
            "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "acc_01arz3ndektsv4rrffq69g5fav",
            "acc_01ARZ3NDEKTSV4RRFFQ69G5FAU",
            "acc_01ARZ3NDEKTSV4RRFFQ69G5FA",
            "acc_x_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "acc_81ARZ3NDEKTSV4RRFFQ69G5FAV",
            "acc_\u{e9}1ARZ3NDEKTSV4RRFFQ69G5FA",
        ] {
            assert_eq!(made_at(id), None, "{id}");
        }
    }

    #[test]
    fn a_key_is_known_for_as_long_as_stripe_surely_keeps_it() {
        let day = 24 * HOUR;
        for (api, age, is_known) in [
            (AccountsApi::V1, 23 * HOUR - 1, true),
            (AccountsApi::V1, 23 * HOUR, false),
            (AccountsApi::V1, -23 * HOUR, false),
            (AccountsApi::V2, 29 * day - 1, true),
            (AccountsApi::V2, -29 * day + 1, true),
            (AccountsApi::V2, 29 * day, false),
        ] {
            assert_eq!(is_key_known(Some(1_000), 1_000 + age, api), is_known);
            assert!(!is_key_known(None, 1_000, api));
        }
    }
}
