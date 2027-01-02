//! A checkout that begins: `POST /checkout-sessions` of `route.ts`, `session-entry.ts` and
//! `buy-now-preparation.ts`.
//!
//! The session and what became of the request are stored together or not at all. So whoever sends the same
//! request again is told the session it opened, and the same key with another request opens nothing.

use crate::{
    NAME, Row,
    attempts::{Asked as Attempt, ENTRY, ENTRY_TARGET},
    cart,
    cart_attempt::{ITEM, Product, misshapen},
    cart_state::{counted, event, listed, number, required, trimmed},
    others::{Others, heard},
    readiness::is_currency,
    sell_list,
    session_change::{
        Chooser, INVALID, NO_SUCH_OPTION, NOT_OFFERED, STANDARD_ALONE, TOO_LARGE, unstored,
        with_receipt,
    },
    session_entry::{Card, Entry, Source},
    session_preview::{self, Asked},
    session_state::{NOT_FOUND, Stop, says},
    sessions::{self, CHANGED, STALE, UNAVAILABLE, UNRESOLVED},
    text,
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{
    Append, Expected, NewEvent, Pool, StoreError, Stored, append_all, create_id, now, read_stream,
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::borrow::Cow;

/// The code of a key that was used for another request.
pub const CONFLICT: &str = "checkout_attempt_conflict";
pub(crate) const USED: &str =
    "This checkout was already started with different details. Nothing new was started.";
const STARTED: &str = "checkout.session.started";

/// `CHECKOUT_MAX_CART_LINES`: the most different items one checkout takes.
pub(crate) const MOST_LINES: usize = 250;
/// `GUEST_CHECKOUT_MAX_CART_LINES`
pub(crate) const MOST_LINES_OF_A_GUEST: usize = 50;

pub(crate) const NOTHING: &str = "Cart must contain at least one line.";
pub(crate) const REPLACED: &str =
    "Selected listing changed. Review item availability before checkout.";
pub(crate) const UNCOUNTED: &str = "Quantity must be a positive integer.";
pub(crate) const NOT_YET: &str =
    "This listing is still becoming available for checkout. Try again shortly.";
/// What Ordering says where there is nothing more to say.
pub(crate) const LOCKED_AWAY: &str = "Locked listing is unavailable.";
pub(crate) const NO_ITEM: &str = "Catalog item not found.";
pub(crate) const INACTIVE: &str = "Checkout lines may only reference active catalog items.";
pub(crate) const ANOTHER_PRODUCT: &str =
    "Checkout line product id does not match the selected options.";
pub(crate) const HALF_A_PRICE: &str = "Checkout Offer price must include both amount and currency.";
pub(crate) const NO_CURRENCY: &str =
    "Checkout Offer price currency must be a three-letter ISO-4217 code.";
pub(crate) const NO_PRICE: &str =
    "Purchase intent requires one complete buyer-authored Offer price.";
pub(crate) const REGROUPED: &str = "Cart readiness split groups must match checkout line listings.";
pub(crate) const TWICE: &str = "Cart readiness split groups must have unique ids.";
const SUBJECT: &str = "Checkout quantity";
const UNPREVIEWED: &str = "What this checkout comes to is not known.";

/// A line of a session before it is stored: `CheckoutSessionLine`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Draft {
    /// The Listing it is bought from, where one is known.
    pub listing: Option<String>,
    pub cart_line: Option<String>,
    pub item: String,
    pub product: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub options: Vec<(String, String)>,
    pub summary: Option<String>,
    /// What a buyer offers, and in which currency.
    pub price: Option<(String, String)>,
    pub quantity: f64,
    pub preference: Option<String>,
    pub availability: String,
}

impl Draft {
    fn of(product: Product, item: &str) -> Self {
        Self {
            item: item.to_owned(),
            product: product.id,
            title: product.title,
            subtitle: product.subtitle,
            options: product.options,
            summary: product.summary,
            ..Self::default()
        }
    }

    /// `normalizeLine`
    fn told(&self) -> Result<Value, Stop> {
        let maybe = |text: &Option<String>| trimmed(text.as_deref()).map(str::to_owned);
        let needed = |text, refusal: &'static str| {
            let text = required(text, refusal).map_err(refused)?;
            Ok::<_, Stop>(text.to_owned())
        };
        let price = self.price.as_ref();
        let amount = price.and_then(|(amount, _)| trimmed(Some(amount)));
        let currency = price.and_then(|(_, currency)| trimmed(Some(currency)));
        let currency = currency.map(str::to_uppercase);
        if amount.is_some() != currency.is_some() {
            return Err(refused(HALF_A_PRICE));
        }
        if currency.as_deref().is_some_and(|code| !is_currency(code)) {
            return Err(refused(NO_CURRENCY));
        }
        let listing = maybe(&self.listing);
        Ok(json!({
            "listingId": listing,
            "cartLineId": maybe(&self.cart_line),
            "catalogItemId": needed(&self.item, "Checkout lines must reference a catalog item.")?,
            "productId": needed(&self.product, "Checkout lines must reference a product.")?,
            "itemTitle": needed(&self.title, "Checkout lines must include an item title snapshot.")?,
            "itemSubtitle": maybe(&self.subtitle),
            "selectedOptions": listed(&self.options),
            "productSummary": maybe(&self.summary),
            "offerPriceAmount": amount,
            "offerPriceCurrencyCode": currency,
            "quantity": counted(self.quantity, SUBJECT).map_err(refused)?,
            "fulfillmentMode": if listing.is_some() { "locked-listing" } else { "optimize" },
            "lockedListingId": listing,
            "sellerPreferenceId": maybe(&self.preference),
            "availabilityState": self.availability,
        }))
    }
}

/// A session before it is stored: `StartCheckoutSessionCommand`.
#[derive(Default)]
struct New<'a> {
    source: &'static str,
    shipping: &'static str,
    goal: &'a str,
    lines: Vec<Draft>,
    /// The revision of what Ordering said it comes to, and all it said.
    preview: Option<(String, Value)>,
    /// How the cart was judged.
    readiness: Value,
    presented: Option<String>,
    /// For how long its buyer may go on with what an agent began, in milliseconds.
    lasts: Option<i64>,
}

impl New<'_> {
    /// `StartCheckoutSession` of `decideCheckoutSession`
    fn event(self, session: &str, buyer: &str, at: &str) -> Result<NewEvent, Stop> {
        let is_offer = self.source == OFFER;
        let lines = self.lines.iter().map(Draft::told);
        let lines = lines.collect::<Result<Vec<_>, _>>()?;
        if is_offer && lines.iter().any(|line| line["offerPriceAmount"].is_null()) {
            return Err(refused(NO_PRICE));
        }
        let handoff = match self.readiness.is_null() {
            true => Value::Null,
            false => handoff(&self.readiness, &lines)?,
        };
        if is_offer && self.shipping != "standard" {
            return Err(Stop::refused(NO_SUCH_OPTION, STANDARD_ALONE));
        }
        let (revision, preview) = self.preview.unzip();
        let until = self.lasts.map(|lasts| later(at, lasts)).transpose()?;
        Ok(event(
            STARTED,
            json!({
                "sessionId": session,
                "buyerAccountId": buyer,
                "sourceType": self.source,
                "optimizationGoal": self.goal,
                "fulfillmentPreviewRevision": revision,
                "fulfillmentPreviewSnapshot": preview,
                "cartReadinessSnapshot": self.readiness,
                "presentedAnonymousCartId": self.presented,
                "splitGroupHandoff": handoff,
                "shippingOption": self.shipping,
                "lines": lines,
                "handoffExpiresAt": until,
                "createdAt": at,
            }),
        ))
    }
}

fn later(at: &str, lasts: i64) -> Result<String, Failed> {
    let Parsed::Ms(at) = time::parse(at) else {
        return Err(unread());
    };
    time::iso(at + lasts).ok_or_else(unread)
}

/// `normalizeSplitGroupHandoff`: the parcels a cart comes in. They were made from these very lines, so
/// each parcel names a Listing of theirs once, also for several lines. What can be amiss is only that
/// the short hashes two parcels are named by are the same.
fn handoff(readiness: &Value, lines: &[Value]) -> Result<Value, Stop> {
    let groups = &readiness["fulfillmentGroups"];
    let sorted = |of: Vec<&Value>| {
        let ids = of.into_iter().map(|id| id.as_str().map(str::to_owned));
        let mut ids: Vec<String> = ids.collect::<Option<_>>().ok_or_else(unread)?;
        js::sort(&mut ids);
        Ok::<_, Failed>(ids)
    };
    let mut named = Vec::new();
    for group in groups.as_array().ok_or_else(unread)? {
        let name = &group["groupId"];
        if named.contains(&name) {
            return Err(refused(TWICE));
        }
        named.push(name);
        let of = |name: &str| group[name].as_array().ok_or_else(unread);
        let ids = of("lineIds")?;
        let own = lines
            .iter()
            .filter(|line| ids.contains(&line["cartLineId"]));
        let mut own = sorted(own.map(|line| &line["lockedListingId"]).collect())?;
        own.dedup();
        if own != sorted(of("listingIds")?.iter().collect())? {
            return Err(refused(REGROUPED));
        }
    }
    let id = readiness["snapshotId"].as_str().ok_or_else(unread)?;
    Ok(json!({
        "status": "ready",
        "groups": groups,
        "supportReference": format!("CS-{}", id.to_uppercase()),
    }))
}

/// `assertCartFitsOneCheckout`: how many items have to wait for another checkout.
pub(crate) fn too_many(count: usize, most: usize) -> String {
    let over = count - most;
    format!(
        "One checkout takes up to {most} different items, and this cart has {count}. Remove {over} of them, check out, and then buy the rest."
    )
}

const OFFER: &str = "offer-intent";
const BUY_NOW: &str = "buy-now";

/// `unresolvedFulfillment`: why nothing of what is bought now can be sent.
fn away(preview: &Value) -> String {
    let reason = preview["unavailableLines"][0]["reason"].as_str();
    let reason = trimmed(reason).filter(|reason| *reason != LOCKED_AWAY);
    reason.unwrap_or(NOT_YET).to_owned()
}

/// `firstPreviewShippingAddress`: where the first preview of what a buyer checks out is for.
pub(crate) async fn first_address(db: &Pool, buyer: &str) -> Result<Option<Value>, Failed> {
    let saved = all(db, sell_list::ADDRESSES, &[Bind::Text(buyer)]).await?;
    saved.first().map(address).transpose()
}

/// `checkoutShippingAddressFromSavedAddress`
fn address(row: &Row) -> Result<Value, Failed> {
    let of = |column: &str| row.get(column).ok_or_else(unread);
    Ok(json!({
        "shippingAddressId": text(row, "shipping_address_id")?,
        "name": of("recipient_name")?,
        "company": of("company")?,
        "line1": of("line1")?,
        "line2": of("line2")?,
        "city": of("city")?,
        "state": of("state")?,
        "postalCode": of("postal_code")?,
        "country": of("country")?,
        "phone": of("phone")?,
        "email": of("email")?,
    }))
}

fn refused(message: impl Into<Cow<'static, str>>) -> Stop {
    Stop::refused(INVALID, message)
}

/// What Ordering said of what an agent wants, or a refusal that names no reason. An agent hears none of
/// Ordering's, and nothing was stored yet.
fn unnamed(preview: Result<Answer, Failed>) -> Result<Value, Stop> {
    match preview {
        Ok(answer) if answer.status.is_success() => Ok(answer.body),
        Ok(_) => Err(refused(UNPREVIEWED)),
        Err(why) => {
            tracing::warn!(
                r#type = "checkout.agent.preview-failed",
                reason = %why,
                "What an agent's checkout comes to could not be worked out."
            );
            Err(refused(UNPREVIEWED))
        }
    }
}

/// `unresolvedFulfillmentError`
fn unresolved() -> Stop {
    Stop::refused(UNRESOLVED, UNAVAILABLE)
}
/// The session a request has opened, now or before, and the events that say so.
#[derive(Debug, PartialEq)]
struct Started {
    session: String,
    last: i64,
    events: Vec<String>,
}

impl Started {
    fn of(session: &str, stored: &[Stored]) -> Self {
        let mut started = Self {
            session: session.to_owned(),
            last: 0,
            events: Vec::new(),
        };
        started.and(stored);
        started
    }

    /// `resolveCheckoutEntryAttempt` and `checkoutEntryReplayCommitMetadata`, of what is recorded of a
    /// request. A key that was used for another one is a conflict, and so is one nobody can tell that of.
    fn replayed(told: &Value) -> Result<Self, Stop> {
        let receipt = &told["commitReceipt"];
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let started = || {
            (told["ownerStatus"] == "committed").then_some(())?;
            Some(Self {
                session: text(&told["sessionId"])?,
                last: receipt["globalPosition"].as_str()?.parse().ok()?,
                events: vec![text(&receipt["eventId"])?],
            })
        };
        started().ok_or_else(|| Stop::refused(CONFLICT, USED))
    }

    /// `checkoutCommitMetadataFromSources`
    fn and(&mut self, stored: &[Stored]) {
        for event in stored {
            self.last = self.last.max(event.position);
            if !self.events.contains(&event.id) {
                self.events.push(event.id.clone());
            }
        }
    }

    /// `checkoutSessionStartedResponse`
    fn told(self) -> Value {
        let told = json!({ "session_id": self.session, "status": "started" });
        let events: Vec<&str> = self.events.iter().map(String::as_str).collect();
        with_receipt(told, self.last, &events)
    }
}

/// Opens a session, or tells the one this request has opened before. `who` names no session yet.
pub async fn start(
    who: &Chooser<'_>,
    is_guest: bool,
    others: &Others,
    entry: &Entry,
    key: Option<&str>,
) -> Result<Value, Stop> {
    let hash = entry.hash();
    let attempt = key.map(|key| Attempt::named(who.buyer, ENTRY, ENTRY_TARGET, &hash, key));
    if let Some(attempt) = &attempt
        && let Some(told) = attempt.known(who.db).await?
    {
        return Started::replayed(&told).map(Started::told);
    }
    let start = Start {
        who,
        others,
        entry,
        attempt,
        session: entry.session(who.buyer, key),
        lasts: None,
    };
    let started = match &entry.source {
        Source::Cart {
            snapshot,
            revision,
            decisions,
            presented,
        } => {
            let most = match is_guest {
                true => MOST_LINES_OF_A_GUEST,
                false => MOST_LINES,
            };
            let presented = presented.clone();
            let judged = match cart::to_start(who.db, who.buyer, presented, decisions, most).await?
            {
                cart::Brought::Nothing => return Err(Stop::refused("cart_empty", NOTHING)),
                cart::Brought::TooMany(count) => {
                    return Err(Stop::refused(TOO_LARGE, too_many(count, most)));
                }
                cart::Brought::Judged(judged) => *judged,
            };
            start.cart(judged, [snapshot, revision]).await?
        }
        Source::BuyNow {
            listing,
            card,
            locked,
            preference,
        } => {
            let preference = preference.as_deref();
            let new = start.buy_now(card, [listing, locked], preference).await?;
            start.stored(new).await?
        }
        Source::Offer {
            card,
            amount,
            currency,
        } => start.offer(card, [amount, currency]).await?,
    };
    Ok(started.told())
}

/// What an agent begins for a buyer.
pub(crate) struct Handed<'a> {
    /// What it asked for, by which its attempt is known.
    pub entry: &'a Entry,
    /// The Listing it is of, which there is.
    pub listing: &'a String,
    pub card: &'a Card,
    pub key: &'a str,
    /// The id its session has.
    pub session: String,
    pub lasts: i64,
}

/// The session an attempt has opened before: `resolveEntryAttempt`.
pub(crate) async fn begun(
    who: &Chooser<'_>,
    entry: &Entry,
    key: &str,
) -> Result<Option<String>, Stop> {
    let hash = entry.hash();
    let attempt = Attempt::named(who.buyer, ENTRY, ENTRY_TARGET, &hash, key);
    let told = attempt.known(who.db).await?;
    let started = told.map(|told| Started::replayed(&told)).transpose()?;
    Ok(started.map(|started| started.session))
}

/// Opens a session for an agent's buyer: `prepareBuyNowCheckout`, as `create_checkout` calls it. Beside its
/// id it tells what Ordering said it comes to.
pub(crate) async fn hand_over(
    who: &Chooser<'_>,
    others: &Others,
    handed: Handed<'_>,
) -> Result<(String, Value), Stop> {
    let hash = handed.entry.hash();
    let start = Start {
        who,
        others,
        entry: handed.entry,
        attempt: Some(Attempt::named(
            who.buyer,
            ENTRY,
            ENTRY_TARGET,
            &hash,
            handed.key,
        )),
        session: Some(handed.session),
        lasts: Some(handed.lasts),
    };
    let bought = [handed.listing, handed.listing];
    let new = start.buy_now(handed.card, bought, None).await?;
    let preview = new.preview.as_ref().map(|(_, preview)| preview.clone());
    let started = start.stored(new).await?;
    Ok((started.session, preview.unwrap_or_default()))
}

struct Start<'a> {
    who: &'a Chooser<'a>,
    others: &'a Others,
    entry: &'a Entry,
    attempt: Option<Attempt<'a>>,
    /// The id this request always opens, where it has one.
    session: Option<String>,
    lasts: Option<i64>,
}

impl Start<'_> {
    /// `createFromCart`, and what its order would come to for the address its page is going to send.
    async fn cart(
        &self,
        judged: cart::Judged,
        [snapshot, revision]: [&String; 2],
    ) -> Result<Started, Stop> {
        let now = &judged.snapshot;
        if now.body["snapshotId"] != **snapshot || now.body["sourceRevision"] != **revision {
            return Err(Stop::refused(STALE, CHANGED));
        }
        if now.status != "ready" || now.unresolved > 0 {
            return Err(unresolved());
        }
        let new = New {
            source: sessions::CART,
            shipping: self.shipping()?,
            goal: self.entry.goal,
            readiness: now.whole(),
            lines: judged.lines,
            presented: judged.presented,
            ..New::default()
        };
        let mut started = self.stored(new).await?;
        match self.previewed(&started.session).await {
            Ok(stored) => started.and(&stored),
            // Without a preview this checkout can never be paid, so its buyer hears it now.
            Err(Stop::Refused { code, message }) if code == TOO_LARGE => {
                return Err(Stop::Refused { code, message });
            }
            // After anything else its page asks for the preview again.
            Err(Stop::Refused { code, .. }) => {
                tracing::info!(code, "a checkout that began has no preview yet");
            }
            Err(Stop::Failed(failed)) => {
                tracing::warn!("a checkout that began has no preview yet: {}", failed.0);
            }
        }
        Ok(started)
    }

    async fn previewed(&self, session: &str) -> Result<Vec<Stored>, Stop> {
        let who = self.of(session);
        let row = sessions::read(who.db, who.buyer, session).await?;
        let Some(row) = row.filter(|row| !sessions::is_committed(row)) else {
            return Ok(Vec::new());
        };
        let address = match says(row.get("shipping_address")) {
            true => None,
            false => self.address().await?,
        };
        let asked = Asked {
            address,
            ..Asked::default()
        };
        session_preview::recorded(&who, self.others, &row, asked).await
    }

    /// `prepareBuyNowCheckout` and `createBuyNow`
    async fn buy_now(
        &self,
        card: &Card,
        [listing, locked]: [&String; 2],
        preference: Option<&str>,
    ) -> Result<New<'_>, Stop> {
        if locked.is_empty() {
            return Err(unresolved());
        }
        let address = self.address().await?;
        if !(card.quantity.fract() == 0.0 && card.quantity >= 1.0) {
            return Err(Stop::refused("invalid_quantity", UNCOUNTED));
        }
        let product = self.product(card).await?;
        let mut body = json!({
            "checkoutSessionId": self.session,
            "sourceType": BUY_NOW,
            "shippingOption": self.entry.shipping,
            "optimizationGoal": self.entry.goal,
            "lines": [{
                "listingId": listing,
                "cartLineId": null,
                "catalogItemId": card.item,
                "productId": card.product,
                "itemTitle": product.title,
                "itemSubtitle": product.subtitle,
                "productSummary": product.summary,
                "selectedOptions": card.options_json(),
                "quantity": number(card.quantity),
                "fulfillmentMode": "locked-listing",
                "lockedListingId": locked,
                "sellerPreferenceId": preference,
            }],
        });
        if let Some(address) = address {
            body["shippingAddress"] = address;
        }
        let preview = self.others.previews.preview(self.who.buyer, &body).await;
        let preview = match self.lasts {
            None => heard(preview?)?,
            Some(_) => unnamed(preview)?,
        };
        if preview["readyLineKeys"]
            .as_array()
            .is_none_or(Vec::is_empty)
        {
            return Err(Stop::refused(UNRESOLVED, away(&preview)));
        }
        let wanted = js::trim(listing);
        if !wanted.is_empty() && wanted != locked {
            return Err(Stop::refused(STALE, REPLACED));
        }
        let revision = js::trim(preview["revision"].as_str().unwrap_or_default()).to_owned();
        if revision.is_empty() {
            return Err(unresolved());
        }
        let line = Draft {
            listing: Some(locked.clone()),
            quantity: card.quantity,
            preference: preference.map(str::to_owned),
            availability: "available".into(),
            ..Draft::of(product, &card.item)
        };
        let new = New {
            source: BUY_NOW,
            shipping: self.shipping()?,
            goal: self.entry.goal,
            lines: vec![line],
            preview: Some((revision, preview)),
            lasts: self.lasts,
            ..New::default()
        };
        Ok(new)
    }

    /// `createOfferIntent`
    async fn offer(&self, card: &Card, [amount, currency]: [&String; 2]) -> Result<Started, Stop> {
        let product = self.product(card).await?;
        let line = Draft {
            price: Some((amount.clone(), currency.clone())),
            quantity: card.quantity,
            availability: "waiting-for-supply".into(),
            ..Draft::of(product, &card.item)
        };
        let new = New {
            source: OFFER,
            shipping: self.shipping()?,
            goal: self.entry.goal,
            lines: vec![line],
            ..New::default()
        };
        self.stored(new).await
    }

    fn of<'s>(&'s self, session: &'s str) -> Chooser<'s> {
        Chooser {
            session,
            ..*self.who
        }
    }

    /// `normalizeShippingOption`
    fn shipping(&self) -> Result<&'static str, Stop> {
        let said = js::trim(&self.entry.shipping);
        let mut known = ["standard", "expedited", "priority"].into_iter();
        let known = known.find(|known| said == *known);
        known.ok_or_else(|| Stop::refused(NO_SUCH_OPTION, NOT_OFFERED))
    }

    /// `resolveCatalogLine`: the product with the words Checkout's copy of the Catalog has for it.
    async fn product(&self, card: &Card) -> Result<Product, Stop> {
        let items = all(self.who.db, ITEM, &[Bind::Text(&card.item)]).await?;
        let item = items.first().ok_or_else(|| refused(NO_ITEM))?;
        let refusals = [INACTIVE, ANOTHER_PRODUCT];
        let product = Product::of(item, &card.item, &card.product, &card.options, refusals);
        product.map_err(|_| misshapen())?.map_err(refused)
    }

    async fn address(&self) -> Result<Option<Value>, Failed> {
        first_address(self.who.db, self.who.buyer).await
    }

    /// `startSession`. A session that is there under the id of this request is told as it stands,
    /// whatever became of it since.
    async fn stored(&self, new: New<'_>) -> Result<Started, Stop> {
        let source = new.source;
        if let Some(started) = self.existing(source).await? {
            return Ok(started);
        }
        let session = self.session.clone().unwrap_or_else(|| create_id("chk"));
        let who = self.of(&session);
        let first = [new.event(&session, who.buyer, &now())?];
        let stream = who.stream();
        let mut appends = vec![Append {
            stream: &stream,
            expected: Expected::Version(0),
            context: who.context,
            events: &first,
        }];
        let attempt = self.attempt.as_ref().map(|attempt| {
            let mut result = attempt.answer("committed");
            result["sessionId"] = session.as_str().into();
            (attempt.stream(), [attempt.completed(&result)])
        });
        if let Some((stream, events)) = &attempt {
            appends.push(Append {
                stream,
                expected: Expected::Version(0),
                context: who.context,
                events,
            });
        }
        let stored = {
            let mut db = who.db.session().await.map_err(Failed::from)?;
            append_all(&mut db, &appends).await
        };
        match stored {
            Ok(stored) => {
                let mut started = Started::of(&session, &[]);
                for events in &stored {
                    who.commits.record(NAME, events);
                    started.and(events);
                }
                Ok(started)
            }
            Err(StoreError::Conflict) => self.overtaken(source).await,
            Err(error) => Err(unstored(error)),
        }
    }

    /// Another request was first. What it opened is this one's session too where they ask the same.
    async fn overtaken(&self, source: &str) -> Result<Started, Stop> {
        if let Some(attempt) = &self.attempt
            && let Some(told) = attempt.known(self.who.db).await?
        {
            return Started::replayed(&told);
        }
        let existing = self.existing(source).await?;
        existing.ok_or_else(|| unstored(StoreError::Conflict))
    }

    /// `existingStartedSession`
    async fn existing(&self, source: &str) -> Result<Option<Started>, Stop> {
        let Some(session) = &self.session else {
            return Ok(None);
        };
        let who = self.of(session);
        let history = {
            let mut db = who.db.session().await.map_err(Failed::from)?;
            let history = read_stream(&mut db, &who.stream(), usize::MAX).await;
            history.map_err(Failed::from)?
        };
        let Some(first) = history.iter().find(|event| event.kind == STARTED) else {
            return Ok(None);
        };
        let is = |name: &str, value: &str| first.payload[name] == value;
        let is_it =
            is("sessionId", session) && is("buyerAccountId", who.buyer) && is("sourceType", source);
        if !is_it {
            return Err(refused(NOT_FOUND));
        }
        Ok(Some(Started::of(session, &history)))
    }
}

#[cfg(test)]
mod tests;
