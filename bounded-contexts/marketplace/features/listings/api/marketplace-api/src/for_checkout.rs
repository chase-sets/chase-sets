//! What Checkout asks Marketplace for while it answers a request of its own: what a seller would be paid for
//! an offer, and whether a listing has the photos its buyers were promised. The TypeScript asks the same through
//! the ports of its host.

pub use crate::evidence::kept as coverage;
use crate::{
    IDENTITY, NAME, TERMS,
    changes::Stop,
    offer_acceptance::{self, Unpriced},
    previews::{self, Terms},
};
use chase_sets_api_mounts::Hosted;
use chase_sets_commercial_terms_listing_terms as terms;
use chase_sets_event_store::{Pool, now};
use chase_sets_policy_documents as policies;
use serde_json::Value;

/// Why there is no quote, in the words for its seller. None where something could not be read, which is
/// logged and is not for them.
pub type Unquoted = Option<String>;

pub struct Quotes {
    db: Pool,
    terms: Terms,
}

impl Quotes {
    /// # Panics
    /// When the host has no database of Marketplace, Commercial Terms or Identity, as [`Hosted::database`]
    /// says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            terms: Terms {
                db: hosted.database(TERMS),
                accounts: hosted.database(IDENTITY),
            },
        }
    }

    /// `previewOfferAcceptanceTerms`: for this offer, sold from this listing.
    pub async fn acceptance(
        &self,
        seller: &str,
        offer: &str,
        listing: &str,
    ) -> Result<Value, Unquoted> {
        let quoted = offer_acceptance::quoted(&self.db, &self.terms, seller, offer, listing);
        quoted.await.map_err(words)
    }

    /// `quoteSellerTerms`: for any sale at a price.
    pub async fn sale(&self, seller: &str, price: &str) -> Result<Value, Unquoted> {
        let priced = offer_acceptance::priced(&self.terms, seller, price);
        priced.await.map_err(words)
    }

    /// `quotePublicStandardTerms`: for anyone who sells by the standard terms, where there are any.
    pub async fn standard(&self, price: &str) -> Option<Value> {
        let at = now();
        match terms::standard(&self.terms.db, price, &at).await {
            Ok(standard) => Some(previews::published(&standard, &at)),
            Err(why) => {
                words(Unpriced::Unquoted(why));
                None
            }
        }
    }
}

fn words(why: Unpriced) -> Unquoted {
    match why {
        Unpriced::Unquoted(why) => match why.into() {
            policies::Stop::Refused(words) => Some(words),
            policies::Stop::Overtaken => None,
            policies::Stop::Failed(failed) => unread(&failed.0),
        },
        Unpriced::Stopped(Stop::Refused(words)) => Some(words.to_owned()),
        Unpriced::Stopped(Stop::Told(answer)) => {
            let message = answer.body["error"]["message"].as_str();
            message.map(str::to_owned)
        }
        Unpriced::Stopped(Stop::Failed(failed)) => unread(&failed.0),
        Unpriced::Stopped(_) => None,
    }
}

fn unread(why: &str) -> Unquoted {
    tracing::warn!("what a sale comes to could not be read for Checkout: {why}");
    None
}
