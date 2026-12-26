//! One attempt at a command: the ids and the metadata its events carry, by which
//! another send of it finds what the first one did (`listing-attempt.ts`).
use crate::{
    Creation, Decision, Price,
    create::{self, CREATED},
    hash,
    price::UPDATED,
};
use chase_sets_projection_runner::{Fact, Stamped, js};
use serde_json::{Value, json};

/// What a send is known by. It is only ever a hash, so it is none of the keys
/// Marketplace gives a meaning of their own: a browser's recovery command ends in
/// that command's name, and the repricing engine's begins with `repricing:`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Key(String);

impl Key {
    /// `<prefix>_` and the first 48 digits of the hash of `parts`.
    pub fn of(prefix: &str, parts: &[&str]) -> Self {
        let digest = hash(&js::stringify(&json!(parts)));
        Self(format!("{prefix}_{}", &digest[..48]))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A kind of command.
struct Mutation {
    kind: &'static str,
    /// What it is for.
    target: &'static str,
    /// The event without which none of its events count.
    terminal: &'static str,
}

const UPDATE_PRICE: Mutation = Mutation {
    kind: "listing.update-price",
    target: "listing",
    terminal: UPDATED,
};
const CREATE: Mutation = Mutation {
    kind: "listing.create",
    target: "inventory-item",
    terminal: CREATED,
};

/// `ListingAttempt`.
pub struct Attempt {
    mutation: &'static Mutation,
    account: String,
    pub(crate) fingerprint: String,
    pub(crate) request: String,
}

impl Attempt {
    pub fn price(account: &str, key: &Key, price: &Price) -> Option<Self> {
        let request = json!({
            "listingId": price.listing,
            "priceAmount": shortest(&price.amount),
            "priceCurrencyCode": price.currency,
        });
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
        let target = json!({ "kind": of, "id": target });
        let bound = json!([account, kind, target, key.as_str()]);
        Some(Self {
            mutation,
            account: account.to_owned(),
            fingerprint: hash(&js::identity(&bound)),
            request: hash(&js::identity(request)),
        })
    }

    /// What the ids of its events begin with, before a colon and their index.
    pub fn prefix(&self) -> String {
        format!("mla_{}", self.fingerprint)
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
        let last = history.iter().rev().find(own)?;
        let expected = self.metadata();
        let same = |event: &Stamped| {
            let member = |of: &Value, name: &str| of["marketplaceAttempt"][name].clone();
            event.account == self.account
                && ["mutationKind", "attemptKeyFingerprint", "requestHash"]
                    .iter()
                    .all(|name| member(&event.metadata, name) == member(&expected, name))
        };
        if !stamped.iter().all(same) {
            let words = "Marketplace attempt identity was already used for a different command.";
            return Some(Decision::Conflict(words.into()));
        }
        let terminal = |event: &Stamped| event.kind == self.mutation.terminal;
        if !stamped.iter().any(terminal) {
            return Some(Decision::Unknown);
        }
        Some(Decision::Succeeded {
            version: last.version,
            no_op: false,
        })
    }
}

/// `canonicalMarketplaceMoneyAmount` of an amount with two decimals: none of the
/// zeros it ends in. Any other text stays as it is.
fn shortest(amount: &str) -> &str {
    let decimal = |b: u8| b.is_ascii_digit() || b == b'.';
    if !amount.contains('.') || !amount.bytes().all(decimal) {
        return amount;
    }
    amount.trim_end_matches('0').trim_end_matches('.')
}
