//! `POST /payment-methods/setup-sessions` and `POST /payment-methods/setup-sessions/:processorSetupReference/reconcile`:
//! an account saves another way to pay on a page that shows Stripe's form, and that page then asks what came of it.
//! `createSavedCheckoutSetupSession`, `ensureProviderCustomer` and `reconcileSavedCheckoutSetupSession` of
//! `runtime.ts`, with the statements behind them.
//!
//! Stripe is asked only by the request that began the attempt. The same one again gets the setup that was stored, and
//! is told that nobody knows where none was. The account's customer and the setup have keys of their own at Stripe, so
//! neither is made twice there.

use crate::{
    attempts::{Change, Come},
    changes::{Changer, Stop, attempt_of, come, grant, unconfirmed},
    keeping::{self, CONSENT, Saving},
    methods::{self, View},
    resumed::now_ms,
    webhook::effects,
};
use chase_sets_api_mounts::{Acting, Answer, Call, Failed, coerce, sites::Sites};
use chase_sets_event_store::{
    DbError, Param, Pool, Row, Session, Type, column, create_id, now, room::changes_only_databases,
};
use chase_sets_projection_runner::js;
use chase_sets_stripe::{Stripe, setups::NewSetup};
use http::StatusCode;
use serde_json::{Value, json};
use url::Url;

macro_rules! setup {
    ($by:literal) => {
        concat!(
            "\
SELECT setup_reference_id, account_id, processor_setup_reference, processor_client_secret,
  processor_redirect_url, processor_status, provider_customer_reference, agent_grant_id, consent_id, consent_text,
  floor(extract(epoch FROM created_at) * 1000)::int8
FROM payments_saved_checkout_setup_sessions
WHERE ",
            $by,
            " = $1"
        )
    };
}

const BY_OWN_NAME: &str = setup!("setup_reference_id");
const BY_STRIPES_NAME: &str = setup!("processor_setup_reference");

const CUSTOMER: &str = "\
SELECT provider_customer_reference
FROM payments_provider_customers
WHERE account_id = $1
  AND provider = 'stripe'";

const KEEP_CUSTOMER: &str = "\
INSERT INTO payments_provider_customers (
  account_id, provider, provider_customer_reference, display_name, email, created_at, updated_at
) VALUES ($1, 'stripe', $2, NULL, NULL, $3::text::timestamptz, $3::text::timestamptz)
ON CONFLICT (account_id, provider) DO UPDATE
SET provider_customer_reference = EXCLUDED.provider_customer_reference,
    updated_at = EXCLUDED.updated_at";

const KEEP: &str = "\
INSERT INTO payments_saved_checkout_setup_sessions (
  setup_reference_id, account_id, agent_grant_id, provider, provider_customer_reference,
  processor_setup_reference, processor_client_secret, processor_redirect_url, processor_status,
  consent_id, consent_text, created_at, updated_at
) VALUES (
  $1, $2, $3, 'stripe', $4, $5, $6, $7, $8, $9, $10, $11::text::timestamptz, $11::text::timestamptz
)
ON CONFLICT (setup_reference_id) DO UPDATE
SET processor_setup_reference = EXCLUDED.processor_setup_reference,
    processor_client_secret = EXCLUDED.processor_client_secret,
    processor_redirect_url = EXCLUDED.processor_redirect_url,
    processor_status = EXCLUDED.processor_status,
    agent_grant_id = EXCLUDED.agent_grant_id,
    updated_at = EXCLUDED.updated_at";

/// Where a page is left for when nothing says so.
const PAGE: &str = "/account/payment-methods";
pub const BAD_RETURN: &str = "Payment method setup return URL is invalid.";
pub const NO_SETUP: &str = "Setup reference is required.";
/// What is said when the provider could not say what came of a setup. Its own words are never told.
pub const NOT_CONFIRMED: &str = "The payment provider couldn't confirm the card setup. Nothing was charged. Try again in a moment, or start the card setup again.";

/// What the setup of a method is made with.
pub struct Desk<'a> {
    pub db: &'a Pool,
    pub stripe: &'a Stripe,
}

/// The page a setup is made on.
#[derive(Clone, Copy)]
pub struct Shown<'a> {
    /// The site it is left for, and the page there.
    pub site: &'a str,
    pub page: &'a str,
    /// Whether it is Stripe's own.
    pub is_hosted: bool,
}

/// A setup as it is stored.
pub struct Stored {
    pub id: String,
    account: String,
    reference: String,
    client_secret: Option<String>,
    pub redirect_url: Option<String>,
    pub status: String,
    customer: String,
    grant: Option<String>,
    consent: String,
    pub consent_text: String,
    /// In milliseconds, as `now_ms` tells them.
    pub created_at: i64,
}

impl Stored {
    fn read(row: &Row) -> Result<Self, DbError> {
        Ok(Self {
            id: column(row, 0)?,
            account: column(row, 1)?,
            reference: column(row, 2)?,
            client_secret: column(row, 3)?,
            redirect_url: column(row, 4)?,
            status: column(row, 5)?,
            customer: column(row, 6)?,
            grant: column(row, 7)?,
            consent: column(row, 8)?,
            consent_text: column(row, 9)?,
            created_at: column(row, 10)?,
        })
    }

    async fn by(db: &mut Session, sql: &str, name: &str) -> Result<Option<Self>, DbError> {
        let rows = db.query(sql, &[(&name, Type::TEXT)]).await?;
        rows.first().map(Self::read).transpose()
    }

    async fn keep(&self, db: &mut Session) -> Result<(), DbError> {
        let of: [Param<'_>; 11] = [
            (&self.id, Type::TEXT),
            (&self.account, Type::TEXT),
            (&self.grant, Type::TEXT),
            (&self.customer, Type::TEXT),
            (&self.reference, Type::TEXT),
            (&self.client_secret, Type::TEXT),
            (&self.redirect_url, Type::TEXT),
            (&self.status, Type::TEXT),
            (&self.consent, Type::TEXT),
            (&self.consent_text, Type::TEXT),
            (&now(), Type::TEXT),
        ];
        db.execute(KEEP, &of).await?;
        Ok(())
    }

    /// `savedCheckoutSetupSessionSnapshot`
    fn shown(self, publishable_key: Option<&str>) -> Value {
        let mut shown = json!({
            "setup_reference_id": self.id,
            "processor_setup_reference": self.reference,
            "processor_client_secret": self.client_secret,
            "processor_redirect_url": self.redirect_url,
            "processor_status": self.status,
        });
        if let Some(key) = publishable_key {
            shown["processor_publishable_key"] = key.into();
        }
        shown
    }
}

/// `ensureProviderCustomer`: the account's name at Stripe, which it is given once.
pub(crate) async fn customer(db: &Pool, stripe: &Stripe, account: &str) -> Result<String, Stop> {
    let of: [Param<'_>; 1] = [(&account, Type::TEXT)];
    let known = db.session().await?.query(CUSTOMER, &of).await?;
    if let Some(row) = known.first() {
        return Ok(column(row, 0)?);
    }
    let name = format!("Chase Sets account {account}");
    let key = format!("payments:account:{account}:stripe:customer");
    let customer = stripe.customer(account, &name, &key).await?;
    let of: [Param<'_>; 3] = [
        (&account, Type::TEXT),
        (&customer, Type::TEXT),
        (&now(), Type::TEXT),
    ];
    let mut db = db.session().await?;
    db.execute(KEEP_CUSTOMER, &of).await?;
    Ok(customer)
}

impl Desk<'_> {
    pub async fn begin(
        &self,
        call: Call,
        acting: Option<&Acting>,
        sites: Sites,
        publishable_key: Option<&str>,
    ) -> Result<Answer, Failed> {
        // Stripe is asked once the attempt is stored, and nobody else answers after that.
        changes_only_databases();
        let changer = Changer::of(self.db, &call)?;
        let site = sites.public(&call);
        let body = match changer.read(call.body).await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let begun = async {
            let page = match &body["returnUrlPath"] {
                Value::Null => PAGE.to_owned(),
                page => coerce::string(page).ok_or_else(|| unconfirmed("the page has no text"))?,
            };
            let shown = Shown {
                site: &site,
                page: &page,
                is_hosted: false,
            };
            let id = attempt_of(&body)?;
            self.begun(&changer, shown, id, grant(acting)).await
        };
        Ok(match begun.await {
            Ok(setup) => Answer::new(StatusCode::CREATED, setup.shown(publishable_key)),
            Err(stop) => stop.answer(),
        })
    }

    /// The setup its account goes on with.
    pub async fn begun(
        &self,
        changer: &Changer<'_>,
        shown: Shown<'_>,
        id: &str,
        grant: Option<&str>,
    ) -> Result<Stored, Stop> {
        let return_url = return_url(shown.site, shown.page).ok_or(Stop::Refused(BAD_RETURN))?;
        let return_url = &*return_url;
        let is_hosted = shown.is_hosted;
        let change = Change::Setup {
            return_url,
            is_hosted,
        };
        let attempt = changer.attempt(grant, change, id);
        let mut db = self.db.session().await?;
        let mut at = come(&mut db, &attempt).await?;
        if at == Come::Nowhere {
            at = changer.begin(&mut db, &attempt, &create_id("scs")).await?;
        }
        let (setup, is_done) = match at {
            Come::New(setup) => {
                // Nobody waits for a connection meanwhile.
                drop(db);
                let page = is_hosted.then(|| left_for(return_url, &setup));
                let made = self.made(changer.account(), setup, grant, page.as_deref());
                let made = made.await?;
                let mut db = self.db.session().await?;
                made.keep(&mut db).await?;
                changer.end(&mut db, &attempt, &made.id, true).await?;
                return Ok(made);
            }
            Come::Begun(setup) => (setup, false),
            Come::Done(setup) => (setup, true),
            Come::Nowhere => return Err(unconfirmed("the attempt that was begun has no history")),
        };
        let stored = Stored::by(&mut db, BY_OWN_NAME, &setup).await?;
        let stored = stored.filter(|stored| stored.account == changer.account());
        let stored = stored.ok_or_else(|| unconfirmed("the setup was not stored"))?;
        if !is_done {
            changer.end(&mut db, &attempt, &setup, true).await?;
        }
        Ok(stored)
    }

    /// Has Stripe make the setup, and the account's customer where it has none.
    async fn made(
        &self,
        account: &str,
        id: String,
        grant: Option<&str>,
        left_for: Option<&str>,
    ) -> Result<Stored, Stop> {
        let customer = customer(self.db, self.stripe, account).await?;
        let consent = create_id("consent");
        let new = NewSetup {
            account,
            customer: &customer,
            consent: &consent,
            consent_text: CONSENT,
            left_for,
            idempotency_key: &format!("payments:account:{account}:setup:{id}"),
        };
        let made = self.stripe.begin_setup(&new).await?;
        Ok(Stored {
            id,
            account: account.to_owned(),
            reference: made.reference,
            client_secret: made.client_secret.map(|secret| secret.0),
            redirect_url: made.url.map(|url| url.0),
            status: made.status,
            customer,
            grant: grant.map(str::to_owned),
            consent,
            consent_text: CONSENT.to_owned(),
            created_at: now_ms(),
        })
    }

    /// What came of a setup. A failure without a rule of its own is told to nobody but the log.
    pub async fn finish(&self, call: Call) -> Result<Answer, Failed> {
        changes_only_databases();
        let changer = Changer::of(self.db, &call)?;
        let name = js::trim(call.params.get("processorSetupReference"));
        if name.is_empty() {
            return Ok(Stop::Refused(NO_SETUP).answer());
        }
        Ok(match self.finished(&changer, name).await {
            Ok(method) => Answer::ok(json!({ "instrument": method })),
            Err(Stop::Unconfirmed(why)) => return Err(Failed(why)),
            Err(Stop::Provider(error)) => {
                tracing::error!(
                    ?error,
                    "A card setup could not be confirmed at the provider."
                );
                Stop::Refused(NOT_CONFIRMED).answer()
            }
            Err(stop) => stop.answer(),
        })
    }

    pub async fn finished(&self, changer: &Changer<'_>, name: &str) -> Result<Option<Value>, Stop> {
        let mut db = self.db.session().await?;
        let account = changer.account();
        let mut setup = Stored::by(&mut db, BY_STRIPES_NAME, name).await?;
        if setup.is_none() {
            setup = Stored::by(&mut db, BY_OWN_NAME, name).await?;
        }
        let Some(setup) = setup.filter(|setup| setup.account == account) else {
            return Ok(None);
        };
        // Nobody waits for a connection meanwhile.
        drop(db);
        let stands = self.stripe.setup(&setup.reference).await?;
        let mut db = self.db.session().await?;
        db.begin().await?;
        keeping::lock_account(&mut db, account).await?;
        keeping::set_up(&mut db, &setup.reference, &stands.status, &now()).await?;
        let Some(method) = &stands.method else {
            db.commit().await?;
            return Ok(None);
        };
        let saving = Saving {
            account,
            customer: &setup.customer,
            grant: setup.grant.as_deref(),
            consent: Some(&setup.consent),
            consent_text: Some(&setup.consent_text),
            action: "setup-completed",
        };
        let (method, effect) = keeping::save(&mut db, method, saving).await?;
        keeping::publish(&mut db, &changer.context, account).await?;
        let row = methods::one(&mut db, account, &method).await?;
        db.commit().await?;
        drop(db);
        if let Some(effect) = effect {
            effects::attempt(self.db, self.stripe, &effect).await;
        }
        let row = row.and_then(|row| View::Management.shown(row));
        Ok(row.map(Value::Object))
    }
}

/// Where Stripe's own page is left for, so that whoever is there knows which setup it was.
fn left_for(return_url: &str, id: &str) -> String {
    let joint = if return_url.contains('?') { '&' } else { '?' };
    let id = coerce::encode_uri_component(id);
    format!("{return_url}{joint}setupReferenceId={id}")
}

/// `normalizeSavedCheckoutSetupReturnUrl`: where the page is left for, on the site that shows it. None where that is no
/// page of the site.
fn return_url(site: &str, page: &str) -> Option<String> {
    let site = js::trim(site).trim_end_matches('/');
    let page = Some(js::trim(page)).filter(|page| !page.is_empty());
    let page = page.unwrap_or(PAGE);
    if !page.starts_with('/') || page.starts_with("//") {
        return None;
    }
    let url = Url::parse(&format!("{site}{page}")).ok()?;
    let is_web = ["https", "http"].contains(&url.scheme());
    if !is_web || url.origin() != Url::parse(site).ok()?.origin() {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    let query = url.query().filter(|query| !query.is_empty());
    let query = query.map(|query| format!("?{query}")).unwrap_or_default();
    Some(format!("{origin}{}{query}", url.path()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_setup_is_left_for_a_page_of_its_own_site() {
        for (site, page, right) in [
            (
                "https://shop.example",
                "",
                "https://shop.example/account/payment-methods",
            ),
            (
                "https://shop.example//",
                " /a/./b/../c ",
                "https://shop.example/a/c",
            ),
            (
                "https://Shop.example:443",
                "/a?b=1#c",
                "https://shop.example/a?b=1",
            ),
            ("http://shop.test:5173", "/A/?", "http://shop.test:5173/A/"),
            (
                "https://shop.example",
                "/a b?c=\u{e9}",
                "https://shop.example/a%20b?c=%C3%A9",
            ),
        ] {
            assert_eq!(return_url(site, page).as_deref(), Some(right), "{page}");
        }
        for (site, page) in [
            ("https://shop.example", "account"),
            ("https://shop.example", "//other.example"),
            ("https://shop.example", ".other.example/a"),
            ("https://", "/a"),
            ("ftp://shop.example", "/a"),
            ("", "/a"),
        ] {
            assert_eq!(return_url(site, page), None, "{site} {page}");
        }
    }
}
