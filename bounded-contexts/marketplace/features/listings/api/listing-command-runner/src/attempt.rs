//! One attempt at a command: the ids and the metadata its events carry, by which
//! another send of it finds what the first one did (`listing-attempt.ts`).
use crate::{
    Creation, Decision, Price, Stock,
    create::{self, CREATED},
    engine, hash,
    price::{CAPPED, UPDATED},
};
use chase_sets_marketplace_inventory_supply_runner::{
    listing::{PAUSED, PUBLISHED},
    truthy,
};
use chase_sets_projection_runner::{Fact, Stamped, js};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// What a send is known by. One a job makes is only ever a hash, so it is none of the
/// keys Marketplace gives a meaning of their own: a browser's recovery command ends in
/// that command's name, and a price of the repricing engine begins with `repricing:`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Key(String);

impl Key {
    /// `<prefix>_` and the first 48 digits of the hash of `parts`.
    pub fn of(prefix: &str, parts: &[&str]) -> Self {
        Self::stringified(prefix, &json!(parts))
    }

    /// `of` for parts that are not all texts, in one list.
    pub fn stringified(prefix: &str, parts: &Value) -> Self {
        let digest = hash(&js::stringify(parts));
        Self(format!("{prefix}_{}", &digest[..48]))
    }

    /// The hash of `parts`, whole.
    pub fn hashed(parts: &[&str]) -> Self {
        Self(hash(&js::stringify(&json!(parts))))
    }

    /// The repricing engine's own.
    pub fn engine(key: String) -> Self {
        Self(key)
    }

    /// What a caller names a command, or `None` for a name no attempt can have:
    /// `marketplaceAttemptIdSchema`.
    pub fn given(name: &str) -> Option<Self> {
        let plain = |b: u8| b.is_ascii_alphanumeric() || b"_-".contains(&b);
        let is_one = (22..=128).contains(&name.len()) && name.bytes().all(plain);
        is_one.then(|| Self(name.to_owned()))
    }

    /// `isRepricingEngineKey`.
    fn prices(&self) -> bool {
        self.0.starts_with("repricing:")
    }

    /// What an attempt at one of the engine's prices is named, by the engine's own key.
    fn of_engine(&self) -> Option<Self> {
        let is_one = self.prices() && js::length(&self.0) <= 512;
        is_one.then(|| Self(format!("repricing_{}", hash(&self.0))))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A kind of command.
pub struct Mutation {
    kind: &'static str,
    /// What it is for.
    target: &'static str,
    /// The events without one of which none of its events count.
    terminal: &'static [&'static str],
}

static UPDATE_PRICE: Mutation = Mutation {
    kind: "listing.update-price",
    target: "listing",
    terminal: &[UPDATED],
};
/// A listing of an item, which is its target.
pub static CREATE: Mutation = Mutation {
    kind: "listing.create",
    target: "inventory-item",
    terminal: &[CREATED],
};
/// A listing off sale. What is asked for names the listing and the reason.
pub static PAUSE: Mutation = Mutation {
    kind: "listing.pause",
    target: "listing",
    terminal: &[PAUSED],
};
/// A listing put on sale.
pub static PUBLISH: Mutation = Mutation {
    kind: "listing.publish",
    target: "listing",
    terminal: &[PUBLISHED],
};
/// How many units a listing offers.
pub static QUANTITY: Mutation = Mutation {
    kind: "listing.update-quantity",
    target: "listing",
    terminal: &[CAPPED],
};

/// A listing taken off sale for good.
pub static WITHDRAW: Mutation = Mutation {
    kind: "listing.withdraw",
    target: "listing",
    terminal: &["marketplace.listing.withdrawn"],
};
/// How many units of a listing one buyer can have.
pub static PURCHASE_LIMITS: Mutation = Mutation {
    kind: "listing.update-purchase-limits",
    target: "listing",
    terminal: &["marketplace.listing.purchase-limits-updated"],
};
/// The number of the certificate of a graded card.
pub static CERTIFICATION: Mutation = Mutation {
    kind: "listing.set-certification-number",
    target: "listing",
    terminal: &["marketplace.listing.certification-number-set"],
};

/// Whether a seller's listings and offers are to be had.
pub static AVAILABILITY: Mutation = Mutation {
    kind: "seller.availability",
    target: "seller",
    terminal: &[
        "marketplace.seller-listing-availability.disabled",
        "marketplace.seller-listing-availability.enabled",
        "marketplace.seller-listing-availability.offers-disabled",
        "marketplace.seller-listing-availability.offers-enabled",
    ],
};
/// When they will not be.
pub static AWAY: Mutation = Mutation {
    kind: "seller.away",
    target: "seller",
    terminal: &[
        "marketplace.seller-listing-availability.away-window-scheduled",
        "marketplace.seller-listing-availability.away-window-cancelled",
    ],
};
/// How many open orders a seller takes.
pub static ORDER_CAPACITY: Mutation = Mutation {
    kind: "seller.order-capacity",
    target: "seller",
    terminal: &[
        "marketplace.seller-order-capacity.set",
        "marketplace.seller-order-capacity.cleared",
    ],
};

/// `marketplaceListingMutationKinds`
static MUTATIONS: [&Mutation; 11] = [
    &CREATE,
    &PUBLISH,
    &UPDATE_PRICE,
    &QUANTITY,
    &PURCHASE_LIMITS,
    &CERTIFICATION,
    &PAUSE,
    &WITHDRAW,
    &AVAILABILITY,
    &AWAY,
    &ORDER_CAPACITY,
];

impl Mutation {
    pub fn named(kind: &str) -> Option<&'static Self> {
        MUTATIONS.into_iter().find(|known| known.kind == kind)
    }

    /// `mutationKind`
    pub const fn kind(&self) -> &'static str {
        self.kind
    }

    /// `marketplaceRecoveryTargetKind`
    pub const fn target(&self) -> &'static str {
        self.target
    }
}

/// `attemptKeyFingerprint` of `marketplaceAttemptBinding`, for a command of one of
/// Marketplace's kinds at a target of the kind `of`.
pub fn fingerprint(account: &str, kind: &str, of: &str, target: &str, key: &str) -> String {
    let target = json!({ "kind": of, "id": target });
    hash(&js::identity(&json!([account, kind, target, key])))
}

/// What `marketplaceListingCanonicalRequest` makes of a price.
fn priced(price: &Price) -> Value {
    json!({
        "listingId": price.listing,
        "priceAmount": shortest(&price.amount),
        "priceCurrencyCode": price.currency,
    })
}

/// The hash of what a price asks for, whether or not an attempt can name its listing.
pub fn price_hash(price: &Price) -> String {
    hash(&js::identity(&priced(price)))
}

/// `ListingAttempt`.
pub struct Attempt {
    mutation: &'static Mutation,
    account: String,
    pub(crate) fingerprint: String,
    pub(crate) request: String,
    /// The key and the price of a price the engine planned, or the key alone where nobody
    /// says the price. Its events have the key's own ids, and the oldest record nothing
    /// else of the attempt.
    engine: Option<(String, Option<Price>)>,
}

impl Attempt {
    pub fn price(account: &str, key: &Key, price: &Price) -> Option<Self> {
        let request = priced(price);
        Self::of(&UPDATE_PRICE, account, key, &price.listing, &request)
    }

    pub fn create(account: &str, key: &Key, asked: &Creation) -> Option<Self> {
        let request = json!({
            "inventoryItemId": asked.item,
            "listingIdOverride": asked.listing,
            "publicationScope": "native",
            "priceAmount": shortest(&asked.amount),
            "priceCurrencyCode": asked.currency,
            "quantityCap": asked.cap,
            "purchaseLimits": create::limits(),
        });
        Self::of(&CREATE, account, key, &asked.item, &request)
    }

    /// Of a listing that follows its item's stock, at the attempt's own id
    /// (`listing_id`).
    pub fn stock(account: &str, key: &Key, asked: &Stock) -> Option<Self> {
        let request = json!({
            "inventoryItemId": asked.item,
            "listingIdOverride": null,
            "publicationScope": "native",
            "priceAmount": shortest(&asked.amount),
            "priceCurrencyCode": asked.currency,
            "quantityCap": null,
            "purchaseLimits": create::limits(),
        });
        Self::of(&CREATE, account, key, &asked.item, &request)
    }

    /// `None` also for a key that is not one of the engine's prices.
    pub fn reprice(account: &str, key: &Key, price: &Price) -> Option<Self> {
        Some(Self {
            engine: Some((key.0.clone(), Some(price.clone()))),
            ..Self::price(account, &key.of_engine()?, price)?
        })
    }

    /// One that was sent before, of which only the hash of what it asked for is said:
    /// `listingAttempt` without a request. `None` for a name or a target that is none.
    pub fn sent(
        mutation: &'static Mutation,
        account: &str,
        name: &str,
        target: &str,
        request: &str,
    ) -> Option<Self> {
        let engine = Key(name.to_owned());
        let (key, engine) = match engine.prices() {
            true if mutation.kind == UPDATE_PRICE.kind => {
                (engine.of_engine()?, Some((engine.0, None)))
            }
            true => return None,
            false => (Key::given(name)?, None),
        };
        Some(Self {
            request: request.to_owned(),
            engine,
            ..Self::of(mutation, account, &key, target, &Value::Null)?
        })
    }

    /// `None` also for a key of one of the engine's prices.
    pub fn pause(account: &str, key: &Key, listing: &str) -> Option<Self> {
        let request = json!({ "listingId": listing, "reason": engine::MISSING });
        let attempt = Self::of(&PAUSE, account, key, listing, &request);
        attempt.filter(|_| !key.prices())
    }

    /// `None` also for a key of one of the engine's prices.
    pub fn publish(account: &str, key: &Key, listing: &str) -> Option<Self> {
        let request = json!({ "listingId": listing });
        let attempt = Self::of(&PUBLISH, account, key, listing, &request);
        attempt.filter(|_| !key.prices())
    }

    /// Of a command for the whole account. `request` is what
    /// `marketplaceListingCanonicalRequest` makes of it. `None` for an account no attempt
    /// can name.
    pub fn seller(
        mutation: &'static Mutation,
        account: &str,
        key: &Key,
        request: &Value,
    ) -> Option<Self> {
        Self::of(mutation, account, key, account, request)
    }

    /// Of a command for one listing, or for the item one is to be of. `request` is what
    /// `marketplaceListingCanonicalRequest` makes of it. `None` for a target no attempt
    /// can name.
    pub fn listing(
        mutation: &'static Mutation,
        account: &str,
        key: &Key,
        listing: &str,
        request: &Value,
    ) -> Option<Self> {
        Self::of(mutation, account, key, listing, request)
    }

    /// `mutationKind`.
    pub fn kind(&self) -> &'static str {
        self.mutation.kind
    }

    /// `attemptKeyFingerprint` and `requestHash`.
    pub fn hashes(&self) -> (&str, &str) {
        (&self.fingerprint, &self.request)
    }

    /// Whether what is asked for has this hash.
    pub fn asks(&self, hash: &str) -> bool {
        self.request == hash
    }

    /// `None` for a target no attempt can name.
    fn of(
        mutation: &'static Mutation,
        account: &str,
        key: &Key,
        target: &str,
        request: &Value,
    ) -> Option<Self> {
        let named = |b: u8| b.is_ascii_alphanumeric() || b"_:.,=|%-".contains(&b);
        if !(1..=1024).contains(&target.len()) || !target.bytes().all(named) {
            return None;
        }
        let Mutation {
            kind, target: of, ..
        } = mutation;
        Some(Self {
            mutation,
            account: account.to_owned(),
            fingerprint: fingerprint(account, kind, of, target, key.as_str()),
            request: hash(&js::identity(request)),
            engine: None,
        })
    }

    /// What the ids of its events begin with, before a colon and their index.
    pub fn prefix(&self) -> String {
        match &self.engine {
            Some((key, _)) => key.clone(),
            None => format!("mla_{}", self.fingerprint),
        }
    }

    /// `listingAttemptMetadata`.
    pub fn metadata(&self) -> Value {
        json!({
            "marketplaceAttempt": {
                "schemaVersion": 1,
                "mutationKind": self.mutation.kind,
                "attemptKeyFingerprint": self.fingerprint,
                "requestHash": self.request,
            },
        })
    }

    /// `readListingAttemptReceipt`: what an earlier send did, by the events of the
    /// stream that carry its ids. `None` where there are none.
    pub fn receipt(&self, history: &[Fact], stamped: &[Stamped]) -> Option<Decision> {
        let prefix = format!("{}:", self.prefix());
        let own = |event: &&Fact| event.id.starts_with(&prefix);
        let own: Vec<_> = history.iter().filter(own).collect();
        let last = own.last()?;
        let expected = self.metadata();
        let same = |(event, stored): (&Stamped, &&Fact)| {
            let member = |of: &Value, name: &str| of["marketplaceAttempt"][name].clone();
            let recorded = truthy(&event.metadata["marketplaceAttempt"]);
            event.account == self.account
                && match recorded {
                    true => ["mutationKind", "attemptKeyFingerprint", "requestHash"]
                        .iter()
                        .all(|name| member(&event.metadata, name) == member(&expected, name)),
                    false => self.unrecorded(stored),
                }
        };
        if stamped.len() != own.len() {
            return Some(Decision::Unknown);
        }
        if !stamped.iter().zip(&own).all(same) {
            let words = "Marketplace attempt identity was already used for a different command.";
            return Some(Decision::Conflict(words.into()));
        }
        let terminal = |event: &Stamped| self.mutation.terminal.contains(&event.kind.as_str());
        if !stamped.iter().any(terminal) {
            return Some(Decision::Unknown);
        }
        Some(Decision::Succeeded {
            version: last.version,
            no_op: false,
        })
    }

    /// Whether an event is this attempt's that has its id and says no more of it, as
    /// a price of the engine did before its events recorded what was asked.
    fn unrecorded(&self, event: &Fact) -> bool {
        let Some((key, Some(price))) = &self.engine else {
            return false;
        };
        let data = &event.payload;
        let amount = data["priceAmount"].as_str().map(shortest);
        event.id != format!("{key}:0")
            || (event.kind == UPDATED
                && amount == Some(shortest(&price.amount))
                && data["priceCurrencyCode"] == price.currency.as_str())
    }
}

/// `attemptListingId`: the one listing that an attempt to create one can make, where it
/// names none itself.
pub fn listing_id(account: &str, key: &Key) -> String {
    derived_id("lst", &json!([CREATE.kind, account, key.as_str()]))
}

/// The one id that everybody who knows `parts` makes of them.
pub fn derived_id(prefix: &str, parts: &Value) -> String {
    const DIGITS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let digest = Sha256::digest(js::stringify(parts).as_bytes());
    let digits = digest.iter().take(26).enumerate().map(|(at, byte)| {
        let kept = if at == 0 { byte & 7 } else { byte & 31 };
        char::from(DIGITS[usize::from(kept)])
    });
    digits.fold(format!("{prefix}_"), |id, digit| {
        id + digit.encode_utf8(&mut [0; 4])
    })
}

/// `canonicalMarketplaceMoneyAmount`: a decimal without the spaces around it and without
/// the zeros that say nothing. Any other text stays as it is.
pub fn shortest(amount: &str) -> &str {
    let given = js::trim(amount);
    let (whole, part) = given.split_once('.').unwrap_or((given, "0"));
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || !digits(part) {
        return amount;
    }
    let zeros = whole.bytes().take_while(|b| *b == b'0').count();
    let kept = &given[zeros.min(whole.len() - 1)..];
    match kept.contains('.') {
        true => kept.trim_end_matches('0').trim_end_matches('.'),
        false => kept,
    }
}
