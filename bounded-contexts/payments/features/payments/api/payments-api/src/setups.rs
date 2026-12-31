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
    webhook::effects,
};
use chase_sets_api_mounts::{Acting, Answer, Call, Failed, coerce, proofs, sites::Sites};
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
  processor_redirect_url, processor_status, provider_customer_reference, agent_grant_id, consent_id, consent_text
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
  $1, $2, $3, 'stripe', $4, $5, $6, NULL, $7, $8, $9, $10::text::timestamptz, $10::text::timestamptz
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
/// `ProviderWriteRefused`: a proof began after this request did.
const PROVING: &str = "evidence-window-provider-write:window-ineligible";
pub const NO_SETUP: &str = "Setup reference is required.";
pub const FAILED: &str = "Request failed.";

/// What the setup of a method is made with.
pub struct Desk<'a> {
    pub db: &'a Pool,
    pub control: Option<&'a Pool>,
    pub stripe: &'a Stripe,
    pub sites: Sites,
    pub publishable_key: Option<&'a str>,
}

/// A setup as it is stored.
struct Stored {
    id: String,
    account: String,
    reference: String,
    client_secret: Option<String>,
    redirect_url: Option<String>,
    status: String,
    customer: String,
    grant: Option<String>,
    consent: String,
    consent_text: String,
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
        })
    }

    async fn by(db: &mut Session, sql: &str, name: &str) -> Result<Option<Self>, DbError> {
        let rows = db.query(sql, &[(&name, Type::TEXT)]).await?;
        rows.first().map(Self::read).transpose()
    }

    async fn keep(&self, db: &mut Session) -> Result<(), DbError> {
        let of: [Param<'_>; 10] = [
            (&self.id, Type::TEXT),
            (&self.account, Type::TEXT),
            (&self.grant, Type::TEXT),
            (&self.customer, Type::TEXT),
            (&self.reference, Type::TEXT),
            (&self.client_secret, Type::TEXT),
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
pub(crate) async fn customer(
    db: &Pool,
    stripe: &Stripe,
    control: Option<&Pool>,
    account: &str,
) -> Result<String, Stop> {
    let of: [Param<'_>; 1] = [(&account, Type::TEXT)];
    let known = db.session().await?.query(CUSTOMER, &of).await?;
    if let Some(row) = known.first() {
        return Ok(column(row, 0)?);
    }
    expect_no_proof(stripe, control).await?;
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

/// Looked at again before anything is made at Stripe.
async fn expect_no_proof(stripe: &Stripe, control: Option<&Pool>) -> Result<(), Stop> {
    match proofs::is_open(stripe.is_live(), control).await? {
        true => Err(Stop::Refused(PROVING)),
        false => Ok(()),
    }
}

impl Desk<'_> {
    pub async fn begin(&self, call: Call, acting: Option<&Acting>) -> Result<Answer, Failed> {
        // Stripe is asked once the attempt is stored, and nobody else answers after that.
        changes_only_databases();
        let changer = Changer::of(self.db, &call)?;
        let site = self.sites.public(&call);
        let body = match changer.read(call.body).await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        Ok(
            match self.begun(&changer, &site, &body, grant(acting)).await {
                Ok(Some(setup)) => {
                    Answer::new(StatusCode::CREATED, setup.shown(self.publishable_key))
                }
                Ok(None) => Answer::relayed(),
                Err(stop) => stop.answer(),
            },
        )
    }

    /// The setup its account goes on with. None where only the TypeScript API may begin one now.
    async fn begun(
        &self,
        changer: &Changer<'_>,
        site: &str,
        body: &Value,
        grant: Option<&str>,
    ) -> Result<Option<Stored>, Stop> {
        let page = match &body["returnUrlPath"] {
            Value::Null => PAGE.to_owned(),
            page => coerce::string(page).ok_or_else(|| unconfirmed("the page has no text"))?,
        };
        let id = attempt_of(body)?;
        match proofs::is_open(self.stripe.is_live(), self.control).await {
            Ok(false) => {}
            Ok(true) => return Ok(None),
            Err(error) => {
                tracing::warn!(%error, "Whether a proof of the payment provider is under way is not known.");
                return Ok(None);
            }
        }
        let return_url = return_url(site, &page).ok_or(Stop::Refused(BAD_RETURN))?;
        let return_url = &*return_url;
        let attempt = changer.attempt(grant, Change::Setup { return_url }, id);
        let mut db = self.db.session().await?;
        let mut at = come(&mut db, &attempt).await?;
        if at == Come::Nowhere {
            at = changer.begin(&mut db, &attempt, &create_id("scs")).await?;
        }
        let (setup, is_done) = match at {
            Come::New(setup) => {
                // Nobody waits for a connection meanwhile.
                drop(db);
                let made = self.made(changer.account(), setup, grant).await?;
                let mut db = self.db.session().await?;
                made.keep(&mut db).await?;
                changer.end(&mut db, &attempt, &made.id, true).await?;
                return Ok(Some(made));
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
        Ok(Some(stored))
    }

    /// Has Stripe make the setup, and the account's customer where it has none.
    async fn made(&self, account: &str, id: String, grant: Option<&str>) -> Result<Stored, Stop> {
        let customer = customer(self.db, self.stripe, self.control, account).await?;
        expect_no_proof(self.stripe, self.control).await?;
        let consent = create_id("consent");
        let new = NewSetup {
            account,
            customer: &customer,
            consent: &consent,
            consent_text: CONSENT,
            idempotency_key: &format!("payments:account:{account}:setup:{id}"),
        };
        let made = self.stripe.begin_setup(&new).await?;
        Ok(Stored {
            id,
            account: account.to_owned(),
            reference: made.reference,
            client_secret: made.client_secret.map(|secret| secret.0),
            redirect_url: None,
            status: made.status,
            customer,
            grant: grant.map(str::to_owned),
            consent,
            consent_text: CONSENT.to_owned(),
        })
    }

    /// What came of a setup. Every failure is answered alike, and its reason is logged and not told.
    pub async fn finish(&self, call: Call) -> Result<Answer, Failed> {
        changes_only_databases();
        let changer = Changer::of(self.db, &call)?;
        let name = js::trim(call.params.get("processorSetupReference"));
        let refused = |why| Answer::error(StatusCode::BAD_REQUEST, "validation_failed", why);
        if name.is_empty() {
            return Ok(refused(NO_SETUP));
        }
        Ok(match self.finished(&changer, name).await {
            Ok(method) => Answer::ok(json!({ "instrument": method })),
            Err(Stop::Unconfirmed(why)) => {
                tracing::error!(%why, "What came of a payment method setup is not known.");
                refused(FAILED)
            }
            Err(stop) => stop.answer(),
        })
    }

    async fn finished(&self, changer: &Changer<'_>, name: &str) -> Result<Option<Value>, Stop> {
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
