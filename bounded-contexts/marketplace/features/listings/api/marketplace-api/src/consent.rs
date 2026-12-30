//! Which version of the one consent text the offers need is in force.

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::consent::{self, Authority};

/// `OFFER_PAYMENT_CONSENT_POLICY_KEY`
pub const KEY: &str = "marketplace.offer-payment-consent";
/// The one text there is: `offerPaymentConsentPublications`.
pub const PUBLISHED: &str = "offer-automatic-charge-v1";

/// The version a buyer can agree to, by what the authority says.
pub fn published(authority: &Authority) -> Option<&'static str> {
    (authority.active.as_deref() == Some(PUBLISHED)).then_some(PUBLISHED)
}

/// The stream of the authority.
pub fn stream() -> String {
    consent::stream(KEY)
}

/// A history no command writes is a failure and not no version.
pub async fn authority(db: &Pool) -> Result<Authority, Failed> {
    consent::authority(db, KEY).await
}

/// The version a buyer can agree to.
pub async fn version(db: &Pool) -> Result<Option<&'static str>, Failed> {
    Ok(published(&authority(db).await?))
}
