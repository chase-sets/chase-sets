//! Which version of the one consent text the offers need is in force.

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::consent;

/// `OFFER_PAYMENT_CONSENT_POLICY_KEY`
pub const KEY: &str = "marketplace.offer-payment-consent";
/// The one text there is: `offerPaymentConsentPublications`.
pub const PUBLISHED: &str = "offer-automatic-charge-v1";

/// The version a buyer can agree to. A history no command writes is a failure and not no version.
pub async fn version(db: &Pool) -> Result<Option<&'static str>, Failed> {
    let active = consent::version(db, KEY).await?;
    Ok(active
        .filter(|version| version == PUBLISHED)
        .map(|_| PUBLISHED))
}
