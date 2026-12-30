//! An offer's stream as the incumbent's recovery loader reads it: every fact
//! checked by `marketplaceOfferRecoveryCodec` and folded by
//! `evolveMarketplaceOffer`, as far as the work needs its state.
use crate::{Refused, target};
use chase_sets_marketplace_offer_policy_runner::schema::datetime;
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value};

pub const SUBMITTED: &str = "marketplace.offer.submitted";
pub const PRICE_UPDATED: &str = "marketplace.offer.price-updated";
pub const PAUSED: &str = "marketplace.offer.paused";
pub const RESUMED: &str = "marketplace.offer.resumed";
pub const WITHDRAWN: &str = "marketplace.offer.withdrawn";
pub const ACCEPTED: &str = "marketplace.offer.accepted";
pub const BOUND: &str = "marketplace.offer.buyer-policy-bound";
pub const EVALUATED: &str = "marketplace.offer.managed-evaluated";

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Offer {
    pub id: String,
    pub buyer: String,
    pub catalog_item: String,
    pub product: String,
    pub options: Value,
    pub quantity: i64,
    pub price: String,
    pub currency: Option<String>,
    /// The buyer policy it was bound to, which is for good.
    pub policy: Option<String>,
    /// Neither paused, withdrawn nor accepted.
    pub open: bool,
    pub version: i64,
    /// The operations it was evaluated for.
    pub operations: Vec<String>,
    /// The evaluation that held it, while that is its last fact.
    pub hold: Option<Hold>,
    /// Its last evaluation, whatever came after it.
    pub evaluation: Option<Evaluation>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Evaluation {
    /// The offer's version it was written at.
    pub version: i64,
    /// The consent its evidence names.
    pub revision: Option<f64>,
    /// It brought the offer to its policy's price, or found it there.
    pub priced: bool,
    /// When the Market Price behind it ends.
    pub fresh: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hold {
    pub policy: String,
    pub policy_version: i64,
    pub reason: String,
}

/// None for a stream with no submitted offer.
pub fn fold(history: &[Fact]) -> Result<Option<Offer>, Refused> {
    let mut offer: Option<Offer> = None;
    let mut operations = Vec::new();
    let mut hold = None;
    let mut evaluation = None;
    for fact in history {
        let data = Data(fact.payload.as_object().ok_or(Refused)?);
        hold = None;
        match fact.kind.as_str() {
            SUBMITTED => offer = Some(submitted(data.0).ok_or(Refused)?),
            PRICE_UPDATED => {
                let (_, _, price, currency) = data.common().ok_or(Refused)?;
                if let Some(offer) = &mut offer {
                    offer.price = price.to_owned();
                    offer.currency = currency.map(str::to_owned);
                }
            }
            kind @ (PAUSED | RESUMED | WITHDRAWN) => {
                data.lifecycle().ok_or(Refused)?;
                if let Some(offer) = &mut offer {
                    offer.open = kind == RESUMED;
                }
            }
            // The last fact of any offer, whose evidence is not checked here.
            ACCEPTED => {
                if let Some(offer) = &mut offer {
                    offer.open = false;
                }
            }
            BOUND => {
                let policy = data.bound().ok_or(Refused)?;
                if let Some(offer) = &mut offer {
                    offer.policy = Some(policy.to_owned());
                }
            }
            EVALUATED => {
                let (operation, held) = data.evaluated().ok_or(Refused)?;
                operations.push(operation.to_owned());
                let evidence = &data.0["evidence"];
                evaluation = Some(Evaluation {
                    version: fact.version,
                    revision: evidence["policyRevision"].as_f64(),
                    priced: held.is_none() && data.0["reason"] == "market-price-target",
                    fresh: target::fresh_until(evidence),
                });
                hold = held;
            }
            _ => return Err(Refused),
        }
    }
    Ok(offer.map(|offer| Offer {
        version: history.last().map_or(0, |fact| fact.version),
        operations,
        hold,
        evaluation,
        ..offer
    }))
}

/// The offer a submission makes. An acceptance repeats all of one.
pub fn submitted(data: &Map<String, Value>) -> Option<Offer> {
    let data = Data(data);
    let (id, buyer, price, currency) = data.common()?;
    let address = Data(data.0.get("shippingDestinationSnapshot")?.as_object()?);
    let complete = ["name", "line1", "city", "state", "postalCode", "country"]
        .iter()
        .all(|line| address.id(line).is_some());
    let options = data.0.get("selectedOptions")?;
    let selected = options.as_array()?;
    let known = selected.len() <= 100
        && selected.iter().all(|option| {
            option.as_object().is_some_and(|option| {
                let option = Data(option);
                option.0.len() == 2
                    && option.id("dimensionId").is_some()
                    && option.id("optionId").is_some()
            })
        });
    let described = data.id("itemTitle").is_some()
        && ["itemSubtitle", "productSummary"]
            .iter()
            .all(|key| matches!(data.0.get(*key), Some(Value::String(_) | Value::Null)));
    (complete && known && described).then_some(())?;
    Some(Offer {
        id: id.to_owned(),
        buyer: buyer.to_owned(),
        catalog_item: data.id("catalogItemId")?.to_owned(),
        product: data.id("productId")?.to_owned(),
        options: options.clone(),
        quantity: data.count("quantityRequested")?,
        price: price.to_owned(),
        currency: currency.map(str::to_owned),
        open: true,
        ..Offer::default()
    })
}

struct Data<'a>(&'a Map<String, Value>);

impl<'a> Data<'a> {
    /// `z.string().min(1).max(1024)`, counted in code points as zod does.
    fn id(&self, key: &str) -> Option<&'a str> {
        let text = self.0.get(key)?.as_str()?;
        (1..=1024).contains(&text.chars().count()).then_some(text)
    }

    /// `z.number().int().positive().safe()`.
    fn count(&self, key: &str) -> Option<i64> {
        let number = self.0.get(key)?.as_f64()?;
        let whole = number.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&number);
        whole.then_some(number as i64)
    }

    /// The offer, its buyer, an amount spelled `/^\d+\.\d{2}$/`, and its
    /// currency, which old facts leave out.
    fn common(&self) -> Option<(&'a str, &'a str, &'a str, Option<&'a str>)> {
        let price = self.0.get("priceAmount")?.as_str()?;
        let (whole, cents) = price.split_once('.')?;
        let digits = |text: &str| text.bytes().all(|b| b.is_ascii_digit());
        if whole.is_empty() || cents.len() != 2 || !digits(whole) || !digits(cents) {
            return None;
        }
        let currency = match self.0.get("priceCurrencyCode") {
            None | Some(Value::Null) => None,
            Some(Value::String(code))
                if code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase()) =>
            {
                Some(code.as_str())
            }
            Some(_) => return None,
        };
        Some((
            self.id("offerId")?,
            self.id("buyerAccountId")?,
            price,
            currency,
        ))
    }

    fn lifecycle(&self) -> Option<()> {
        self.id("offerId")?;
        self.id("buyerAccountId")?;
        moment(self.0.get("at")?.as_str()?).then_some(())
    }

    fn bound(&self) -> Option<&'a str> {
        self.id("offerId")?;
        self.id("buyerAccountId")?;
        self.id("policyId")
    }

    /// The operation evaluated for, and the hold it ended in, if it did.
    fn evaluated(&self) -> Option<(&'a str, Option<Hold>)> {
        self.id("offerId")?;
        self.0.get("evidence")?.as_object()?;
        let hold = Hold {
            policy: self.id("policyId")?.to_owned(),
            policy_version: self.count("policyVersion")?,
            reason: self.id("reason")?.to_owned(),
        };
        let held = match self.0.get("status")?.as_str()? {
            "applied" => None,
            "held" => Some(hold),
            _ => return None,
        };
        Some((self.id("operationId")?, held))
    }
}

/// `z.iso.datetime({ offset: true })`: a time ending in `Z` or an offset.
pub fn moment(text: &str) -> bool {
    let offset = text.len().checked_sub(6).and_then(|at| {
        let (time, offset) = text.split_at_checked(at)?;
        let (hours, minutes) = offset.strip_prefix(['+', '-'])?.split_once(':')?;
        let within = |part: &str, limit: u8| {
            part.len() == 2
                && part.bytes().all(|b| b.is_ascii_digit())
                && part.parse::<u8>().is_ok_and(|n| n < limit)
        };
        (within(hours, 24) && within(minutes, 60)).then_some(time)
    });
    match offset {
        Some(time) => datetime(&format!("{time}Z")),
        None => datetime(text),
    }
}
