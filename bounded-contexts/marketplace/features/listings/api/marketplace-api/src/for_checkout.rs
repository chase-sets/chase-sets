//! What Checkout asks Marketplace for while it answers a request of its own: what a seller would be paid for
//! an offer, whether a listing has the photos its buyers were promised, and the steps a confirmed Sell List is
//! made of. The TypeScript asks the first two through the ports of its host, and sends the steps to these routes.

pub use crate::evidence::kept as coverage;
pub use crate::offer_acceptance::SETTINGS;
pub use crate::recovery::Unproven;
use crate::{
    IDENTITY, INVENTORY, NAME, ORDERING, PRICING, TERMS,
    changes::{Maker, Stop},
    listing_create, listing_stock,
    offer_acceptance::{self, Market, Paced, Unpriced},
    outside::Outside,
    previews::{self, Terms},
    routes::{FORBIDDEN, LISTINGS_MANAGE, LISTINGS_VIEW, OFFERS_MANAGE},
};
use chase_sets_api_mounts::{Answer, Body, Bytes, Caller, Commits, Failed, Hosted};
use chase_sets_commercial_terms_listing_terms as terms;
use chase_sets_event_store::{Pool, Trace, now};
use chase_sets_policy_documents as policies;
use chase_sets_projection_runner::js;
use http::{HeaderMap, StatusCode};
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

/// Who sells, as a request of their own to Marketplace would say it.
pub struct Asking<'a> {
    pub caller: &'a Caller,
    pub trace: Option<Trace>,
    /// Where it is told what Marketplace stored. The answer of the request is told on its own.
    pub commits: Commits,
    /// Where they ask from, as the request says it to a context that is asked for them.
    pub address: String,
}

/// Why a step was not taken, or why nobody can say whether it was.
#[derive(Clone, Debug, PartialEq)]
pub struct Missed {
    /// Empty where Marketplace gave none, as are the words.
    pub code: String,
    pub words: String,
    /// Whether Marketplace refused the step, and did not fail at it.
    pub is_refused: bool,
    /// For an Offer that Marketplace says is accepted, where that is not shown to be by this step.
    pub unproven: Option<Unproven>,
}

impl Missed {
    fn refused(code: &str, words: &str) -> Self {
        Self {
            code: code.to_owned(),
            words: words.to_owned(),
            is_refused: true,
            unproven: None,
        }
    }

    /// `MarketplaceCommandRecoveryError`: nobody can say whether it was taken.
    fn unconfirmed() -> Self {
        Self {
            code: String::new(),
            words: String::new(),
            is_refused: false,
            unproven: None,
        }
    }

    /// `MarketplaceApiError`, as `marketplaceErrorCode` and `errorBodyMessage` of `marketplace-handoff.ts` read it.
    fn told(answer: &Answer) -> Self {
        let said = |of: &Value, name: &str| {
            let said = of.get(name).and_then(Value::as_str);
            js::trim(said.unwrap_or_default()).to_owned()
        };
        let error = &answer.body["error"];
        let words = Some(said(error, "message")).filter(|words| !words.is_empty());
        Self {
            code: said(error, "code"),
            words: words.unwrap_or_else(|| said(&answer.body, "message")),
            is_refused: answer.status < StatusCode::INTERNAL_SERVER_ERROR,
            unproven: None,
        }
    }

    /// The host answers 500 to it, and logs it as this does.
    fn failed(failed: &Failed) -> Self {
        tracing::error!("a step of a Sell List failed: {}", failed.0);
        Self {
            code: "internal_error".into(),
            ..Self::unconfirmed()
        }
    }
}

/// The steps a confirmed Sell List is made of. Each is the route's own, with who may take it and how often.
pub struct Sales {
    db: Pool,
    /// What products are worth.
    market: Pool,
    /// What sellers have in stock.
    stock: Pool,
    /// Where the orders of accepted offers take their places.
    orders: Pool,
    terms: Terms,
    outside: Outside,
    accepting: Paced,
}

impl Sales {
    /// # Panics
    /// When the host has no database of a context that a step reads, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            market: hosted.database(PRICING),
            stock: hosted.database(INVENTORY),
            orders: hosted.database(ORDERING),
            terms: Terms {
                db: hosted.database(TERMS),
                accounts: hosted.database(IDENTITY),
            },
            outside: Outside::new(hosted),
            accepting: Paced::new(hosted),
        }
    }

    /// `acceptOfferMatch`, and then `getOfferAcceptanceAttempt`: what an account accepts is accepted once under
    /// its name. Where the answer does not say whether it was, what is stored does, and is asked once.
    pub async fn accept(&self, by: &Asking<'_>, offer: &str, body: Value) -> Result<(), Missed> {
        let maker = by.may(&[OFFERS_MANAGE, LISTINGS_VIEW])?;
        let account = &by.caller.account_id;
        if let Some(refused) = self.accepting.refuse(account, &by.address) {
            return Err(Missed::told(&refused));
        }
        let market = Market {
            db: &self.db,
            prices: &self.market,
            terms: &self.terms,
            orders: &self.orders,
            outside: &self.outside,
        };
        let told = offer_acceptance::accept(market, &maker, offer, sent(&body)).await;
        match &told {
            Ok(answer) if is_definite(answer) && !answer.status.is_success() => {
                return Err(Missed::told(answer));
            }
            Ok(_) => {}
            Err(failed) => tracing::error!("an offer could not be accepted: {}", failed.0),
        }
        let stored = offer_acceptance::stored_of(&self.db, account, offer, &body).await;
        match (told.is_ok_and(|answer| answer.status.is_success()), stored) {
            (true, Ok(_)) => Ok(()),
            (true, Err(why)) => Err(Missed {
                unproven: Some(why),
                ..Missed::unconfirmed()
            }),
            (false, Ok(event)) => {
                by.commits.record(NAME, &[event]);
                Ok(())
            }
            (false, Err(_)) => Err(Missed::unconfirmed()),
        }
    }

    /// `createListing`: what the route tells of the listing.
    pub async fn create(&self, by: &Asking<'_>, body: &Value) -> Result<Value, Missed> {
        let maker = by.may(&[LISTINGS_MANAGE])?;
        let of = listing_create::Sources {
            terms: &self.terms,
            stock: &self.stock,
        };
        let headers = HeaderMap::new();
        heard(listing_create::create(&self.db, of, &maker, &headers, sent(body)).await)
    }

    /// `publishListing`
    pub async fn publish(&self, by: &Asking<'_>, id: &str, body: &Value) -> Result<(), Missed> {
        let maker = by.may(&[LISTINGS_MANAGE])?;
        let of = listing_stock::Sources {
            terms: &self.terms,
            outside: &self.outside,
        };
        let (db, step) = (&self.db, listing_stock::Step::Publish);
        let headers = HeaderMap::new();
        let told = listing_stock::change(db, of, &maker, step, id, &headers, sent(body)).await;
        heard(told).map(drop)
    }
}

impl Asking<'_> {
    fn may(&self, permissions: &[&str]) -> Result<Maker, Missed> {
        if permissions.iter().any(|needed| !self.caller.may(needed)) {
            return Err(Missed::refused("authorization_forbidden", FORBIDDEN));
        }
        let (trace, commits) = (self.trace.clone(), self.commits.clone());
        Ok(Maker::new(self.caller, trace, commits))
    }
}

fn sent(body: &Value) -> Body {
    let body = Bytes::from(js::stringify(body));
    Body::new(async { Ok(body) })
}

/// `isDefiniteMarketplaceCommandResponse`: whether Marketplace says what became of it. Of the failures only one
/// does: that no offer can be accepted right now, which is said before one is.
fn is_definite(answer: &Answer) -> bool {
    let code = &answer.body["error"]["code"];
    if answer.status < StatusCode::INTERNAL_SERVER_ERROR {
        code != "history_incomplete"
    } else {
        code == "offer_order_admission_unavailable"
    }
}

fn heard(told: Result<Answer, Failed>) -> Result<Value, Missed> {
    match told {
        Ok(answer) if answer.status.is_success() => Ok(answer.body),
        Ok(answer) => Err(Missed::told(&answer)),
        Err(failed) => Err(Missed::failed(&failed)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_step_that_was_not_taken_has_the_code_and_the_words_of_its_answer() {
        for (body, code, words) in [
            (
                json!({ "error": { "code": " a ", "message": " Not so. " } }),
                "a",
                "Not so.",
            ),
            (json!({ "error": { "code": "a", "message": " " } }), "a", ""),
            (
                json!({ "error": { "code": "a" }, "message": "Not so." }),
                "a",
                "Not so.",
            ),
            (json!({ "error": { "message": "Not so." } }), "", "Not so."),
            (json!({ "error": "Not so." }), "", ""),
            (json!({ "error": { "message": 7 } }), "", ""),
            (Value::Null, "", ""),
        ] {
            let answer = Answer::new(StatusCode::CONFLICT, body);
            assert_eq!(Missed::told(&answer), Missed::refused(code, words));
        }
        let failed = Answer::error(StatusCode::SERVICE_UNAVAILABLE, "a", "Not so.");
        assert!(!Missed::told(&failed).is_refused);
    }

    #[test]
    fn only_a_refusal_with_its_reason_says_what_became_of_a_step() {
        let answer = |status: u16, code: &str| {
            Answer::error(StatusCode::from_u16(status).unwrap(), code, "No.")
        };
        assert!(is_definite(&answer(409, "fee_quote_stale")));
        assert!(is_definite(&answer(429, "rate_limited")));
        assert!(!is_definite(&answer(409, "history_incomplete")));
        assert!(!is_definite(&answer(503, "unavailable")));
        assert!(is_definite(&answer(
            503,
            "offer_order_admission_unavailable"
        )));
    }

    #[test]
    fn a_step_is_only_taken_for_whoever_may_take_it() {
        let caller = |permissions: Vec<&'static str>| Caller {
            tenant_id: "ten_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions,
        };
        let may = |permissions| {
            let caller = caller(permissions);
            let by = Asking {
                caller: &caller,
                trace: None,
                commits: Commits::default(),
                address: "local".into(),
            };
            by.may(&[OFFERS_MANAGE, LISTINGS_VIEW]).map(drop)
        };
        assert_eq!(may(vec![LISTINGS_VIEW, OFFERS_MANAGE]), Ok(()));
        let refused = Err(Missed::refused("authorization_forbidden", FORBIDDEN));
        for permissions in [vec![], vec![LISTINGS_VIEW], vec![OFFERS_MANAGE]] {
            assert_eq!(may(permissions), refused);
        }
    }
}
