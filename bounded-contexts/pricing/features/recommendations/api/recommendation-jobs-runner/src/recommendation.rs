//! What a recommendation's own stream allows (domain.ts), for the commands the
//! lane gives: `ProposeRecommendation`, the two marks an apply leaves and
//! `DismissRecommendation`.
use chase_sets_projection_runner::{
    js,
    time::{Parsed, parse},
};
use serde_json::{Map, Value, json};

pub const PROPOSED: &str = "pricing.recommendation.proposed";
const PUBLISHED: &str = "pricing.recommendation.published";
const APPLIED: &str = "pricing.recommendation.applied";
const FAILED: &str = "pricing.recommendation.failed";
const DISMISSED: &str = "pricing.recommendation.dismissed";

/// The members of the state that the commands compare or repeat. A fact that
/// sets one names it as the state does.
const MEMBERS: [&str; 9] = [
    "recommendationId",
    "actionType",
    "listingId",
    "inventoryItemId",
    "marketPriceAmount",
    "marketCurrency",
    "currentPriceAmount",
    "recommendedListAmount",
    "quantityCap",
];

/// A command the stream refuses. Nobody is shown why.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

pub type Event = (&'static str, Value);

pub fn stream(id: &str) -> String {
    format!("pricing.recommendation-{id}")
}

/// `Number(value.toFixed(2))`.
pub fn cents(value: f64) -> f64 {
    js::to_fixed_2(value).parse().unwrap_or(f64::NAN)
}

/// `moneyNumber`.
pub fn number(value: &Value) -> Option<f64> {
    let number = match value {
        Value::String(text) => text.parse().ok(),
        value => value.as_f64(),
    };
    number.filter(|number: &f64| number.is_finite()).map(cents)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Proposed,
    Applied,
    Failed,
    Dismissed,
}

/// A recommendation as its facts leave it, as far as the commands here ask.
#[derive(Debug, Clone, PartialEq)]
pub struct Recommendation {
    /// Null until a fact sets one, and absent where the last fact to set it left
    /// it out, which equals nothing a command asks for.
    members: Map<String, Value>,
    status: Option<Status>,
    /// The payload of a proposal nothing has followed.
    open: Option<Value>,
}

impl Default for Recommendation {
    fn default() -> Self {
        let null = |name: &str| (name.to_owned(), Value::Null);
        Self {
            members: MEMBERS.map(null).into_iter().collect(),
            status: None,
            open: None,
        }
    }
}

/// A recommendation and the version its stream was read at, 0 for a stream
/// without facts.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Stream {
    pub recommendation: Recommendation,
    pub version: i64,
    /// Where among the facts of every stream its price was last recommended, 0
    /// where it was not.
    pub suggested: i64,
    /// How often it was applied, and when last, in milliseconds.
    pub applied: usize,
    pub applied_at: Option<i64>,
}

impl Stream {
    /// Applies the next fact, read from the stream's start or from a proposal on.
    /// False for one that does not follow the last.
    pub fn follow(&mut self, version: i64, kind: &str, data: &Value) -> bool {
        let follows = match self.version {
            0 => version == 1 || version > 1 && kind == PROPOSED,
            last => version == last + 1,
        };
        if follows {
            self.recommendation.apply(kind, data);
            self.version = version;
        }
        follows
    }

    /// Notes of the fact it followed last where that is among all facts and when it
    /// was recorded.
    pub fn note(&mut self, kind: &str, position: i64, recorded_at: i64) {
        match kind {
            PROPOSED | PUBLISHED => self.suggested = position,
            APPLIED => {
                self.applied += 1;
                self.applied_at = Some(recorded_at);
            }
            _ => {}
        }
    }
}
/// `ProposeRecommendation`, without the time it is observed at.
#[derive(Debug, Clone, PartialEq)]
pub struct Proposal {
    pub recommendation: String,
    pub catalog_item: String,
    pub seller: String,
    pub action: String,
    pub listing: Option<String>,
    pub inventory_item: Option<String>,
    pub market_price: f64,
    pub currency: String,
    pub signal: &'static str,
    pub current_price: Option<f64>,
    pub list: f64,
    pub reason: &'static str,
    pub quantity_cap: Option<i64>,
}

impl Recommendation {
    /// `evolvePricingRecommendation`. A proposal sets every member, so a fold may
    /// start at any one of them.
    pub fn apply(&mut self, kind: &str, data: &Value) {
        let set: &[&str] = match kind {
            "pricing.market-price-snapshot.recorded" => {
                &["recommendationId", "marketPriceAmount", "marketCurrency"]
            }
            PUBLISHED => &["recommendedListAmount"],
            PROPOSED => &MEMBERS,
            _ => &[],
        };
        for name in set {
            match data.get(name) {
                Some(value) => self.members.insert((*name).into(), value.clone()),
                None => self.members.remove(*name),
            };
        }
        self.status = match kind {
            PROPOSED => Some(Status::Proposed),
            APPLIED => Some(Status::Applied),
            FAILED => Some(Status::Failed),
            DISMISSED => Some(Status::Dismissed),
            _ => self.status,
        };
        self.open = (kind == PROPOSED).then(|| data.clone());
    }

    /// Whether it was applied or dismissed and not proposed again.
    pub fn settled(&self) -> bool {
        matches!(self.status, Some(Status::Applied | Status::Dismissed))
    }

    /// Whether nothing became of its last proposal yet.
    pub fn open(&self) -> bool {
        self.status == Some(Status::Proposed)
    }

    pub fn text(&self, name: &str) -> Option<&str> {
        self.members.get(name)?.as_str()
    }

    /// The price it recommends, with two decimals.
    pub fn amount(&self) -> Option<String> {
        let amount = self.members.get("recommendedListAmount")?.as_f64()?;
        Some(js::to_fixed_2(amount))
    }

    /// The listing's price when it was proposed.
    pub fn current_price(&self) -> Option<f64> {
        number(self.members.get("currentPriceAmount")?)
    }

    pub fn quantity_cap(&self) -> Option<i64> {
        self.members.get("quantityCap")?.as_i64()
    }

    /// `recommendsAnotherPrice`.
    fn recommends_another(&self, amount: Option<&str>) -> bool {
        amount.is_some_and(|amount| self.amount().as_deref() != Some(amount))
    }

    fn is(&self, name: &str, value: &Value) -> bool {
        let held = self.members.get(name);
        held.is_some_and(|held| js::identity(held) == js::identity(value))
    }

    /// `ProposeRecommendation`. None for one a seller has dismissed or applied at
    /// the same prices.
    pub fn propose(
        &self,
        proposal: &Proposal,
        observed_at: &str,
    ) -> Result<Option<Event>, Refused> {
        let list = positive(proposal.list)?;
        let market = positive(proposal.market_price)?;
        let listing = json!(optional(proposal.listing.as_deref()));
        let inventory_item = json!(optional(proposal.inventory_item.as_deref()));
        if self.settled()
            && self.is("actionType", &json!(proposal.action))
            && self.is("listingId", &listing)
            && self.is("inventoryItemId", &inventory_item)
            && self.is("recommendedListAmount", &json!(list))
            && self.is("marketPriceAmount", &json!(market))
        {
            return Ok(None);
        }
        let id = required(&proposal.recommendation)?;
        let catalog_item = required(&proposal.catalog_item)?;
        let seller = required(&proposal.seller)?;
        let currency = required(&proposal.currency)?;
        let current = proposal.current_price.map(positive).transpose()?;
        if proposal.quantity_cap.is_some_and(|cap| cap <= 0) {
            return Err(Refused);
        }
        let data = json!({
            "recommendationId": id,
            "catalogItemId": catalog_item,
            "sellerAccountId": seller,
            "actionType": proposal.action,
            "listingId": listing,
            "inventoryItemId": inventory_item,
            "marketPriceAmount": market,
            "marketCurrency": currency.to_uppercase(),
            "marketSignalType": proposal.signal,
            "currentPriceAmount": current,
            "recommendedListAmount": list,
            "reason": proposal.reason,
            "quantityCap": proposal.quantity_cap,
            "observedAt": observed_at,
        });
        Ok(Some((PROPOSED, data)))
    }

    /// Whether the stream ends with this proposal, observed at `since` or later:
    /// what a refresh that was cut short finds of what it did.
    pub fn proposed(&self, data: &Value, since: i64) -> bool {
        let terms = |data: &Value| {
            let mut data = data.clone();
            if let Some(data) = data.as_object_mut() {
                data.remove("observedAt");
            }
            js::identity(&data)
        };
        let Some(open) = &self.open else {
            return false;
        };
        let observed = open.get("observedAt").and_then(Value::as_str).map(parse);
        matches!(observed, Some(Parsed::Ms(at)) if at >= since) && terms(open) == terms(data)
    }

    /// The id its facts give it, without which nothing can be said of it.
    fn id(&self) -> Result<&Value, Refused> {
        let id = self.members.get("recommendationId");
        id.filter(|id| !id.is_null() && *id != "").ok_or(Refused)
    }

    /// `MarkRecommendationApplied` at a price. None for one already applied, or that
    /// recommends another price by now.
    pub fn applied(
        &self,
        listing: &str,
        amount: Option<&str>,
        applied_at: &str,
    ) -> Result<Option<Event>, Refused> {
        let id = self.id()?;
        if self.status == Some(Status::Applied) || self.recommends_another(amount) {
            return Ok(None);
        }
        let listing = required(listing)?;
        let data = json!({
            "recommendationId": id,
            "appliedListingId": listing,
            "appliedAt": applied_at,
        });
        Ok(Some((APPLIED, data)))
    }

    /// `MarkRecommendationFailed`, at a price or whatever it recommends. None for one
    /// applied or dismissed, or that recommends another price by now.
    pub fn failed(
        &self,
        words: &str,
        amount: Option<&str>,
        failed_at: &str,
    ) -> Result<Option<Event>, Refused> {
        let id = self.id()?;
        if self.settled() || self.recommends_another(amount) {
            return Ok(None);
        }
        let words = required(words)?;
        let data = json!({
            "recommendationId": id,
            "errorMessage": words,
            "failedAt": failed_at,
        });
        Ok(Some((FAILED, data)))
    }

    /// `DismissRecommendation`. None for one already dismissed.
    pub fn dismiss(&self, dismissed_at: &str) -> Result<Option<Event>, Refused> {
        let id = self.id()?;
        if self.status == Some(Status::Dismissed) {
            return Ok(None);
        }
        let data = json!({ "recommendationId": id, "dismissedAt": dismissed_at });
        Ok(Some((DISMISSED, data)))
    }
}

/// `positiveAmount`.
fn positive(value: f64) -> Result<f64, Refused> {
    if !value.is_finite() || value <= 0.0 {
        return Err(Refused);
    }
    Ok(cents(value))
}

/// `requiredText`.
fn required(value: &str) -> Result<&str, Refused> {
    optional(Some(value)).ok_or(Refused)
}

/// `optionalText`.
fn optional(value: Option<&str>) -> Option<&str> {
    value.map(js::trim).filter(|text| !text.is_empty())
}
