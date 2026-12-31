//! What a cart is after its events, and what a change makes of it: `domain.ts` of the cart, as far as
//! a request changes one.

use crate::readiness::{collated, is_currency};
use chase_sets_api_mounts::money;
use chase_sets_event_store::{NewEvent, Stored};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

const ADDED: &str = "checkout.cart.line-added";
const QUANTITY: &str = "checkout.cart.line-quantity-set";
const FULFILLMENT: &str = "checkout.cart.line-fulfillment-set";
const REMOVED: &str = "checkout.cart.line-removed";
pub(crate) const CHECKED_OUT: &str = "checkout.cart.checked-out";
const CLAIMED: &str = "checkout.cart.claimed-by-account";
const LOCKED: &str = "locked-listing";

pub const NOT_YOURS: &str = "Cart is owned by a different account.";
pub const NO_LINE: &str = "Cart line not found.";
pub const LINE_TAKEN: &str = "Cart line has already been added.";
pub const UNSTARTED: &str = "Cart has not been initialized.";
pub const EMPTY: &str = "Cart must contain at least one line.";

/// Why a change is refused, in the words its sender reads.
pub type Refused = String;

/// What tells one line from another of the same card.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Line {
    pub id: String,
    pub item: String,
    pub product: String,
    pub is_locked: bool,
    pub listing: Option<String>,
    pub preference: Option<String>,
    pub quantity: f64,
    /// Who sells the Listing that was chosen.
    pub seller: Option<String>,
    /// All its events say of it, for a cart that takes it over.
    pub said: Map<String, Value>,
}

/// `CheckoutCartState`
#[derive(Clone, Debug, Default, PartialEq)]
pub struct State {
    /// The key it was filled under, which stays when an account claims it.
    pub filled_by: Option<String>,
    pub claimed_by: Option<String>,
    pub lines: Vec<Line>,
}

/// The Listing somebody chose, as they saw it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Seen {
    pub listing: String,
    pub seller: Option<String>,
    pub seller_name: Option<String>,
    pub seller_slug: Option<String>,
    pub amount: Option<String>,
    pub currency: Option<String>,
    pub version: Option<f64>,
    pub source: Option<String>,
}

/// Who a line is to be bought from.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Wanted {
    pub is_locked: bool,
    pub listing: Option<String>,
    pub preference: Option<String>,
    pub seen: Option<Seen>,
}

/// A new line, with the words and the picture the Catalog has for it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NewLine {
    pub id: String,
    pub item: String,
    pub product: String,
    pub language: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    /// The picture, its sizes, and what is shown while it loads: its address, words and sizes.
    pub picture: [Option<String>; 5],
    /// Each dimension and its option, one of each dimension.
    pub options: Vec<(String, String)>,
    pub summary: Option<String>,
    pub quantity: f64,
    pub wanted: Wanted,
}

impl State {
    /// None for a history that cannot be read.
    pub fn of(history: &[Stored]) -> Option<Self> {
        let mut state = Self::default();
        for event in history {
            state.take(&event.kind, event.payload.as_object()?)?;
        }
        Some(state)
    }

    /// `evolveCheckoutCart`. None for an event it cannot fold.
    pub fn take(&mut self, kind: &str, data: &Map<String, Value>) -> Option<()> {
        let said = |name: &str| data.get(name).and_then(Value::as_str).map(str::to_owned);
        let id = said("lineId").unwrap_or_default();
        match kind {
            ADDED => {
                for name in PICTURE {
                    optional(data, name)?;
                }
                let listing = optional(data, "lockedListingId")?.map(str::to_owned);
                let preference = optional(data, "sellerPreferenceId")?.map(str::to_owned);
                let seller = seen(data)?.and_then(|seen| seen.seller);
                self.filled_by = said("buyerAccountId");
                self.lines.push(Line {
                    id,
                    item: said("catalogItemId").unwrap_or_default(),
                    product: said("productId").unwrap_or_default(),
                    is_locked: listing.is_some() || is_locked(data),
                    listing,
                    preference,
                    quantity: quantity(data),
                    seller,
                    said: data.clone(),
                });
            }
            QUANTITY => {
                for line in self.lines.iter_mut().filter(|line| line.id == id) {
                    line.quantity = quantity(data);
                    line.hear(data, &["quantity"]);
                }
            }
            FULFILLMENT => {
                for line in self.lines.iter_mut().filter(|line| line.id == id) {
                    line.seller = seen(data)?.and_then(|seen| seen.seller);
                    line.is_locked = is_locked(data);
                    line.listing = said("lockedListingId");
                    line.preference = said("sellerPreferenceId");
                    line.hear(data, &CHOICE);
                }
            }
            REMOVED => self.lines.retain(|line| line.id != id),
            CHECKED_OUT => {
                self.filled_by = said("buyerAccountId");
                self.lines.clear();
            }
            CLAIMED => {
                self.claimed_by = Some(said("accountId")?);
                if self.filled_by.is_none() {
                    self.filled_by = said("sourceOwnerKey");
                }
            }
            _ => return None,
        }
        Some(())
    }

    /// `effectiveCartOwner`
    fn owner(&self) -> Option<&str> {
        self.claimed_by.as_deref().or(self.filled_by.as_deref())
    }

    /// `assertActingOwnerMayWrite` and `requireCartLine`
    fn held(&self, acting: &str, line: &str) -> Result<(), Refused> {
        if self.owner().is_some_and(|owner| owner != acting) {
            return Err(NOT_YOURS.into());
        }
        let is_there = self.lines.iter().any(|held| held.id == line);
        is_there.then_some(()).ok_or_else(|| NO_LINE.into())
    }

    /// `AddCartLine`
    pub fn add(&self, buyer: &str, line: NewLine) -> Result<NewEvent, Refused> {
        let is_another = self.filled_by.as_deref().is_some_and(|by| by != buyer);
        if self.claimed_by.is_some() || is_another {
            return Err(NOT_YOURS.into());
        }
        if self.lines.iter().any(|held| held.id == line.id) {
            return Err(LINE_TAKEN.into());
        }
        let Wanted {
            is_locked,
            listing,
            preference,
            seen,
        } = &line.wanted;
        let listing = trimmed(listing.as_deref());
        let seen = recorded(seen.as_ref(), listing)?;
        not_own(Some(buyer), &seen)?;
        let item = required(&line.item, "Cart lines must reference a catalog item.")?;
        let product = required(&line.product, "Cart lines must reference a product id.")?;
        let title = required(
            &line.title,
            "Cart lines must include an item title snapshot.",
        )?;
        let [url, sizes, loading, loading_words, loading_sizes] =
            line.picture.each_ref().map(|part| trimmed(part.as_deref()));
        Ok(event(
            ADDED,
            json!({
                "buyerAccountId": buyer,
                "lineId": line.id,
                "catalogItemId": item,
                "productId": product,
                "itemLanguageCode": trimmed(line.language.as_deref()),
                "itemTitle": title,
                "itemSubtitle": trimmed(line.subtitle.as_deref()),
                "itemImageUrl": url,
                "itemImageSrcSet": sizes,
                "itemImageLoadingUrl": loading,
                "itemImageLoadingAlt": loading_words,
                "itemImageLoadingSrcSet": loading_sizes,
                "selectedOptions": listed(&line.options),
                "productSummary": trimmed(line.summary.as_deref()),
                "quantity": counted(line.quantity, SUBJECT)?,
                "fulfillmentMode": mode(*is_locked || listing.is_some()),
                "lockedListingId": listing,
                "sellerPreferenceId": trimmed(preference.as_deref()),
                "selectedListingSnapshot": seen,
                "availabilityState": "available",
            }),
        ))
    }

    /// `SetCartLineQuantity`
    pub fn count(&self, acting: &str, line: &str, quantity: f64) -> Result<NewEvent, Refused> {
        self.held(acting, line)?;
        let quantity = counted(quantity, SUBJECT)?;
        Ok(event(
            QUANTITY,
            json!({ "lineId": line, "quantity": quantity }),
        ))
    }

    /// `SetCartLineFulfillment`
    pub fn choose(
        &self,
        acting: &str,
        line: &str,
        wanted: &Wanted,
        availability: &str,
    ) -> Result<NewEvent, Refused> {
        self.held(acting, line)?;
        let listing = trimmed(wanted.listing.as_deref());
        let is_locked = wanted.is_locked || listing.is_some();
        if is_locked && listing.is_none() {
            return Err("Locked cart lines must reference a listing.".into());
        }
        let seen = match is_locked {
            true => recorded(wanted.seen.as_ref(), listing)?,
            false => Value::Null,
        };
        not_own(self.owner(), &seen)?;
        Ok(event(
            FULFILLMENT,
            json!({
                "lineId": line,
                "fulfillmentMode": mode(is_locked),
                "lockedListingId": listing,
                "sellerPreferenceId": trimmed(wanted.preference.as_deref()),
                "selectedListingSnapshot": seen,
                "availabilityState": availability,
            }),
        ))
    }

    /// `RemoveCartLine`
    pub fn remove(&self, acting: &str, line: &str) -> Result<NewEvent, Refused> {
        self.held(acting, line)?;
        Ok(event(REMOVED, json!({ "lineId": line })))
    }

    /// `CheckoutCart`, for whoever the cart is.
    pub fn check_out(&self, at: &str) -> Result<NewEvent, Refused> {
        let Some(owner) = &self.filled_by else {
            return Err(UNSTARTED.into());
        };
        if self.lines.is_empty() {
            return Err(EMPTY.into());
        }
        let data = json!({ "buyerAccountId": owner, "checkedOutAt": at });
        Ok(event(CHECKED_OUT, data))
    }
}

impl Line {
    /// What an event says of these is what holds from then on.
    fn hear(&mut self, data: &Map<String, Value>, names: &[&str]) {
        for name in names {
            let now = data.get(*name).cloned().unwrap_or_default();
            self.said.insert((*name).to_owned(), now);
        }
    }
}

/// Whether an owner is an account, which may have claimed the carts of others: `ownerKeyCanHoldClaims`.
pub fn is_account(owner: &str) -> bool {
    owner.starts_with(ACCOUNT)
}

pub(crate) const ACCOUNT: &str = "acc_";

pub(crate) fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

fn mode(is_locked: bool) -> &'static str {
    if is_locked { LOCKED } else { "optimize" }
}

pub(crate) fn is_locked(data: &Map<String, Value>) -> bool {
    data.get("fulfillmentMode")
        .is_some_and(|mode| mode == LOCKED)
}

fn quantity(data: &Map<String, Value>) -> f64 {
    let quantity = data.get("quantity").and_then(Value::as_f64);
    quantity.unwrap_or(f64::NAN)
}

/// `normalizeOptionalText`
pub(crate) fn trimmed(text: Option<&str>) -> Option<&str> {
    text.map(js::trim).filter(|text| !text.is_empty())
}

/// `normalizeRequiredText`
pub fn required<'a>(text: &'a str, refusal: &str) -> Result<&'a str, Refused> {
    trimmed(Some(text)).ok_or_else(|| refusal.into())
}

/// `normalizeVersionSelection`, which keeps another order than the product's.
pub(crate) fn listed(options: &[(String, String)]) -> Value {
    let mut options: Vec<_> = options.iter().collect();
    options.sort_by(|left, right| collated(&left.0, &right.0));
    let options = options.into_iter();
    options
        .map(|(dimension, option)| json!({ "dimensionId": dimension, "optionId": option }))
        .collect()
}

const SUBJECT: &str = "Cart quantity";
/// The most a page holds of one line: `MAX_LINE_QUANTITY`.
pub(crate) const MOST: i64 = i32::MAX as i64;

/// Whether a quantity is one that `ensurePositiveInteger` takes.
fn is_whole(quantity: f64) -> bool {
    quantity.fract() == 0.0 && quantity > 0.0
}

/// Whether a quantity is one that `ensureLineQuantity` takes.
pub(crate) fn is_countable(quantity: f64) -> bool {
    is_whole(quantity) && quantity <= MOST as f64
}

/// `ensureLineQuantity`, of what `subject` names.
pub(crate) fn counted(quantity: f64, subject: &str) -> Result<Value, Refused> {
    if !is_whole(quantity) {
        return Err(format!("{subject} must be a positive whole number."));
    }
    if !is_countable(quantity) {
        return Err(format!("{subject} must be at most {MOST}."));
    }
    Ok(number(quantity))
}

/// A number as `JSON.stringify` writes it, a whole one without a fraction.
pub(crate) fn number(number: f64) -> Value {
    match number.fract() == 0.0 && number.abs() < i64::MAX as f64 {
        true => (number as i64).into(),
        false => number.into(),
    }
}

/// `normalizeSelectedListingSnapshot`
fn recorded(seen: Option<&Seen>, locked: Option<&str>) -> Result<Value, Refused> {
    let Some(seen) = seen else {
        return Ok(Value::Null);
    };
    let refuse = |refusal: &str| Err(refusal.to_owned());
    let listing = required(
        &seen.listing,
        "Selected listing snapshot must include a listing.",
    )?;
    if locked != Some(listing) {
        return refuse("Selected listing snapshot must match the locked listing.");
    }
    let amount = match trimmed(seen.amount.as_deref()) {
        None => None,
        Some(amount) => match cents(amount) {
            None => return refuse("Selected listing price must be a valid amount."),
            Some(cents) if cents <= 0 => {
                return refuse("Selected listing price must be a positive amount.");
            }
            Some(cents) => Some(money::amount(cents)),
        },
    };
    let currency = trimmed(seen.currency.as_deref()).map(str::to_uppercase);
    if amount.is_some() != currency.is_some() {
        return refuse("Selected listing price must include both amount and currency.");
    }
    if currency.as_deref().is_some_and(|code| !is_currency(code)) {
        return refuse("Selected listing currency is invalid.");
    }
    let is_version = |version: f64| version.fract() == 0.0 && version > 0.0;
    if amount.is_some() && !seen.version.is_some_and(is_version) {
        return refuse("Selected listing price must include its source stream version.");
    }
    let source = seen.source.as_deref().unwrap_or("checkout-cart-request");
    let source = required(source, "Selected listing snapshot source is required.")?;
    Ok(json!({
        "listingId": listing,
        "sellerAccountId": trimmed(seen.seller.as_deref()),
        "sellerDisplayName": trimmed(seen.seller_name.as_deref()),
        "sellerSlug": trimmed(seen.seller_slug.as_deref()),
        "priceAmount": amount,
        "priceCurrencyCode": currency,
        "listingStreamVersion": seen.version.map(number),
        "source": source,
    }))
}

/// `assertCartLineIsNotOwnListing`
fn not_own(buyer: Option<&str>, seen: &Value) -> Result<(), Refused> {
    let seller = seen.get("sellerAccountId").and_then(Value::as_str);
    if buyer.is_some() && buyer == seller {
        return Err("Accounts cannot add their own listings to cart.".into());
    }
    Ok(())
}

/// The amount of a text such as `3`, `3.5` or `3.50`.
fn cents(amount: &str) -> Option<i64> {
    let (whole, part) = amount.split_once('.').unwrap_or((amount, "0"));
    let is_digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let is_amount = is_digits(whole) && is_digits(part) && part.len() <= 2;
    is_amount.then(|| money::cents(amount)).flatten()
}

/// What a change of who sells a line says.
const CHOICE: [&str; 5] = [
    "fulfillmentMode",
    "lockedListingId",
    "sellerPreferenceId",
    "selectedListingSnapshot",
    "availabilityState",
];

const PICTURE: [&str; 4] = [
    "itemImageSrcSet",
    "itemImageLoadingUrl",
    "itemImageLoadingAlt",
    "itemImageLoadingSrcSet",
];

/// `normalizeOptionalText`, which takes a text or nothing. None for anything else.
pub(crate) fn optional<'a>(data: &'a Map<String, Value>, name: &str) -> Option<Option<&'a str>> {
    match data.get(name) {
        None | Some(Value::Null) => Some(None),
        Some(value) => Some(trimmed(Some(value.as_str()?))),
    }
}

/// The Listing that was chosen, if any. None where what an event says of it is refused.
pub(crate) fn seen(data: &Map<String, Value>) -> Option<Option<Seen>> {
    let said = match data.get("selectedListingSnapshot") {
        None | Some(Value::Null) => return Some(None),
        Some(said) => said.as_object()?,
    };
    let text = |name| Some(optional(said, name)?.map(str::to_owned));
    let seen = Seen {
        listing: text("listingId")?.unwrap_or_default(),
        seller: text("sellerAccountId")?,
        seller_name: text("sellerDisplayName")?,
        seller_slug: text("sellerSlug")?,
        amount: text("priceAmount")?,
        currency: text("priceCurrencyCode")?,
        version: said.get("listingStreamVersion").and_then(Value::as_f64),
        source: match said.get("source") {
            None | Some(Value::Null) => None,
            Some(source) => Some(source.as_str()?.to_owned()),
        },
    };
    let locked = optional(data, "lockedListingId")?;
    recorded(Some(&seen), locked).ok()?;
    Some(Some(seen))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attempts::ANONYMOUS;

    fn wanted(listing: &str, seen: Option<Seen>) -> Wanted {
        Wanted {
            is_locked: true,
            listing: Some(listing.into()),
            preference: None,
            seen,
        }
    }

    fn whole_seen() -> Seen {
        Seen {
            listing: " lst_1 ".into(),
            seller: Some("acc_2".into()),
            amount: Some("3.5".into()),
            currency: Some("usd".into()),
            version: Some(2.0),
            ..Seen::default()
        }
    }

    fn line(id: &str) -> NewLine {
        NewLine {
            id: id.into(),
            item: "cat_1".into(),
            product: "cat_1::".into(),
            title: " Weedle ".into(),
            quantity: 2.0,
            ..NewLine::default()
        }
    }

    impl State {
        fn with(mut self, made: Result<NewEvent, Refused>) -> Self {
            let made = made.unwrap();
            self.take(made.kind, made.payload.as_object().unwrap())
                .unwrap();
            self
        }
    }

    #[test]
    fn a_line_is_added_counted_chosen_and_removed_by_its_owner() {
        let empty = State::default();
        let state = empty.clone().with(empty.add("acc_1", line("cli_1")));
        assert_eq!(state.lines[0].quantity, 2.0);
        assert!(!state.lines[0].is_locked);
        for (refused, why) in [
            (state.add("acc_1", line("cli_1")), LINE_TAKEN),
            (state.add("acc_2", line("cli_2")), NOT_YOURS),
            (state.count("acc_2", "cli_1", 1.0), NOT_YOURS),
            (state.count("acc_1", "cli_2", 1.0), NO_LINE),
            (empty.remove("acc_1", "cli_1"), NO_LINE),
        ] {
            assert_eq!(refused.unwrap_err(), why);
        }
        for wrong in [0.0, -1.0, 1.5, f64::NAN, f64::INFINITY] {
            let told = state.count("acc_1", "cli_1", wrong).unwrap_err();
            assert_eq!(told, "Cart quantity must be a positive whole number.");
        }
        let most = 2_147_483_647.0;
        assert!(state.count("acc_1", "cli_1", most).is_ok());
        let told = state.count("acc_1", "cli_1", most + 1.0).unwrap_err();
        assert_eq!(told, "Cart quantity must be at most 2147483647.");
        let state = state.clone().with(state.count("acc_1", "cli_1", 5.0));
        assert_eq!(state.lines[0].quantity, 5.0);
        let choice = wanted(" lst_1", Some(whole_seen()));
        let chosen = state.choose("acc_1", "cli_1", &choice, "available");
        let state = state.clone().with(chosen);
        assert_eq!(state.lines[0].listing.as_deref(), Some("lst_1"));
        assert!(state.lines[0].is_locked);
        let state = state.clone().with(state.remove("acc_1", "cli_1"));
        assert!(state.lines.is_empty());
    }

    #[test]
    fn the_options_of_a_line_are_kept_in_the_order_of_their_dimensions() {
        let option = |dimension: &str| (dimension.to_owned(), "one".to_owned());
        let line = NewLine {
            options: ["form", "Grade", "condition"].map(option).into(),
            ..line("cli_1")
        };
        let added = State::default().add("acc_1", line).unwrap();
        let options = added.payload["selectedOptions"].as_array().unwrap();
        let kept: Vec<_> = options
            .iter()
            .map(|option| &option["dimensionId"])
            .collect();
        assert_eq!(kept, ["condition", "form", "Grade"]);
    }

    #[test]
    fn a_claimed_cart_is_changed_by_who_claimed_it_and_gains_no_line() {
        let empty = State::default();
        let mut state = empty.clone().with(empty.add("anon_1", line("cli_1")));
        let claim = json!({ "sourceOwnerKey": "anon_1", "accountId": "acc_1" });
        state.take(CLAIMED, claim.as_object().unwrap()).unwrap();
        assert_eq!(state.filled_by.as_deref(), Some("anon_1"));
        assert!(state.remove("acc_1", "cli_1").is_ok());
        assert_eq!(state.remove("anon_1", "cli_1").unwrap_err(), NOT_YOURS);
        for buyer in ["anon_1", "acc_1"] {
            assert_eq!(state.add(buyer, line("cli_2")).unwrap_err(), NOT_YOURS);
        }
        let own = Seen {
            seller: Some("acc_1".into()),
            ..whole_seen()
        };
        let choice = wanted("lst_1", Some(own));
        assert_eq!(
            state
                .choose("acc_1", "cli_1", &choice, "available")
                .unwrap_err(),
            "Accounts cannot add their own listings to cart."
        );
    }

    #[test]
    fn a_listing_is_recorded_as_it_was_seen_or_refused() {
        let told = recorded(Some(&whole_seen()), Some("lst_1")).unwrap();
        assert_eq!(
            told,
            json!({
                "listingId": "lst_1", "sellerAccountId": "acc_2", "sellerDisplayName": null, "sellerSlug": null,
                "priceAmount": "3.50", "priceCurrencyCode": "USD", "listingStreamVersion": 2,
                "source": "checkout-cart-request",
            })
        );
        let with = |change: fn(&mut Seen)| {
            let mut seen = whole_seen();
            change(&mut seen);
            recorded(Some(&seen), Some("lst_1")).unwrap_err()
        };
        for (told, why) in [
            (
                with(|seen| seen.listing = " ".into()),
                "Selected listing snapshot must include a listing.",
            ),
            (
                with(|seen| seen.listing = "lst_2".into()),
                "Selected listing snapshot must match the locked listing.",
            ),
            (
                with(|seen| seen.amount = Some("3.505".into())),
                "Selected listing price must be a valid amount.",
            ),
            (
                with(|seen| seen.amount = Some("-3".into())),
                "Selected listing price must be a valid amount.",
            ),
            (
                with(|seen| seen.amount = Some("3.".into())),
                "Selected listing price must be a valid amount.",
            ),
            (
                with(|seen| seen.amount = Some("0.00".into())),
                "Selected listing price must be a positive amount.",
            ),
            (
                with(|seen| seen.currency = None),
                "Selected listing price must include both amount and currency.",
            ),
            (
                with(|seen| seen.amount = None),
                "Selected listing price must include both amount and currency.",
            ),
            (
                with(|seen| seen.currency = Some("us".into())),
                "Selected listing currency is invalid.",
            ),
            (
                with(|seen| seen.version = Some(0.0)),
                "Selected listing price must include its source stream version.",
            ),
            (
                with(|seen| seen.version = Some(f64::NAN)),
                "Selected listing price must include its source stream version.",
            ),
            (
                with(|seen| seen.source = Some(" ".into())),
                "Selected listing snapshot source is required.",
            ),
        ] {
            assert_eq!(told, why);
        }
        // Without a price, a version is kept as it is said. JSON has no word for one that is no number.
        let bare = Seen {
            listing: "lst_1".into(),
            version: Some(f64::NAN),
            ..Seen::default()
        };
        let told = recorded(Some(&bare), Some("lst_1")).unwrap();
        assert_eq!(told["listingStreamVersion"], Value::Null);
    }

    #[test]
    fn whose_name_a_cart_has_says_who_may_claim_others() {
        assert!(is_account("acc_1"));
        assert!(!is_account(&format!("{ANONYMOUS}1")));
    }
}
