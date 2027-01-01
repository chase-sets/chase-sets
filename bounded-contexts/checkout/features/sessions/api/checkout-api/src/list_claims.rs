//! One confirmation at a time sells from each version of a Sell List: `createSellListSaleClaims` of
//! `sale-claims.ts`. Every request claims the version before it asks Marketplace for anything, and takes its claim
//! back only when it is certain that it sold and listed nothing. So a request that stopped keeps the version for
//! its confirmation, which can be repeated.

use crate::{
    attempts::digest,
    list_change::STREAM,
    list_checkout::{CHANGED, Seller, Stop, refused},
    list_merge::Read,
};
use chase_sets_event_store::{Append, Expected, NewEvent, StoreError, Stored, read_stream};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub(crate) const SALE_STREAM: &str = "checkout.sell-list-sale-v1-";
pub(crate) const CLAIMED: &str = "checkout.sell-list.sale-claimed";
pub(crate) const RELEASED: &str = "checkout.sell-list.sale-released";
pub(crate) const INCOMPLETE: &str = "Sell List sale history is incomplete.";
pub(crate) const TRIES: usize = 5;

/// One version of a seller's Sell List, and the confirmation that wants to sell from it.
#[derive(Clone, Copy)]
pub(crate) struct Sale<'a> {
    pub seller: &'a str,
    pub version: i64,
    pub confirmation: &'a str,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Claim {
    Ours,
    /// Another confirmation has it.
    Taken,
    /// The list is no longer at that version.
    Moved,
}

impl Sale<'_> {
    fn stream(&self) -> String {
        let of = json!([self.seller, self.version]);
        format!("{SALE_STREAM}{}", digest(&[&js::stringify(&of)]))
    }

    fn event(&self, kind: &'static str) -> NewEvent {
        NewEvent {
            kind,
            payload: json!({
                "sellerAccountId": self.seller,
                "sellListVersion": self.version,
                "confirmationId": self.confirmation,
            }),
            metadata: Value::Null,
        }
    }

    /// Whose claims are not taken back, if anybody's. None where the events make no sense.
    fn holder<'e>(&self, events: &'e [Stored]) -> Option<Option<&'e str>> {
        let (mut holder, mut claims) = (None, 0);
        for event in events {
            let of = &event.payload;
            let named = of["confirmationId"].as_str()?;
            let is_known = event.kind == CLAIMED || (event.kind == RELEASED && claims > 0);
            let is_ours = of["sellerAccountId"] == self.seller
                && of["sellListVersion"].as_f64() == Some(self.version as f64);
            if !is_known || !is_ours || (claims > 0 && holder != Some(named)) {
                return None;
            }
            holder = Some(named);
            claims += if event.kind == CLAIMED { 1 } else { -1 };
        }
        Some(holder.filter(|_| claims > 0))
    }
}

impl Seller<'_> {
    /// What is stored of the sales of that version: whether another confirmation has it, and how far it is.
    async fn claims(&self, sale: &Sale<'_>) -> Result<(bool, i64), Stop> {
        let events = {
            let mut db = self.db.session().await.map_err(StoreError::from)?;
            read_stream(&mut db, &sale.stream(), usize::MAX).await?
        };
        let holder = sale.holder(&events);
        let holder = holder.ok_or_else(|| refused(CHANGED, INCOMPLETE))?;
        let is_taken = holder.is_some_and(|holder| holder != sale.confirmation);
        Ok((is_taken, events.last().map_or(0, |event| event.version)))
    }

    /// Claims the version, while the list is at it.
    pub(crate) async fn claim(&self, sale: &Sale<'_>) -> Result<Claim, Stop> {
        let (list, stream) = (format!("{STREAM}{}", sale.seller), sale.stream());
        let events = [sale.event(CLAIMED)];
        for _ in 0..TRIES {
            let (is_taken, version) = self.claims(sale).await?;
            if is_taken {
                return Ok(Claim::Taken);
            }
            let held = self.append(&list, sale.version, &[]);
            if self
                .keep(&[held, self.append(&stream, version, &events)])
                .await?
            {
                return Ok(Claim::Ours);
            }
            if Read::of(self.db, sale.seller).await?.version != sale.version {
                return Ok(Claim::Moved);
            }
        }
        Err(Stop::overtaken())
    }

    /// Takes back the claim of this request. It does not depend on the list any more.
    pub(crate) async fn release(&self, sale: &Sale<'_>) -> Result<(), Stop> {
        let (stream, events) = (sale.stream(), [sale.event(RELEASED)]);
        for _ in 0..TRIES {
            let (_, version) = self.claims(sale).await?;
            if self.keep(&[self.append(&stream, version, &events)]).await? {
                return Ok(());
            }
        }
        Err(Stop::overtaken())
    }

    fn append<'a>(&'a self, stream: &'a str, version: i64, events: &'a [NewEvent]) -> Append<'a> {
        Append {
            stream,
            expected: Expected::Version(version),
            context: self.context,
            events,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SALE: Sale<'_> = Sale {
        seller: "acc_1",
        version: 7,
        confirmation: "slc_1",
    };

    fn stored(kind: &str, confirmation: &str) -> Stored {
        let of = Sale {
            confirmation,
            ..SALE
        };
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload: of.event(CLAIMED).payload,
            metadata: Value::Null,
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    #[test]
    fn a_version_has_one_stream_and_its_events_say_who_sells_from_it() {
        // From `createHash("sha256").update(JSON.stringify(["acc_1", 7])).digest("hex")`.
        let hash = "252b7ec5d61667b837cc587bf1b14117ebe8cd4f6099c9f51b78d23e60b4f262";
        assert_eq!(SALE.stream(), format!("{SALE_STREAM}{hash}"));
        let said = js::stringify(&SALE.event(CLAIMED).payload);
        let whole = r#"{"sellerAccountId":"acc_1","sellListVersion":7,"confirmationId":"slc_1"}"#;
        assert_eq!(said, whole);
    }

    #[test]
    fn a_version_is_held_until_every_claim_is_taken_back() {
        let of = |kinds: &[(&str, &str)]| {
            let events = kinds.iter().map(|(kind, by)| stored(kind, by));
            let events: Vec<Stored> = events.collect();
            let holder = SALE.holder(&events);
            holder.map(|holder| holder.map(str::to_owned))
        };
        let held = |by: &str| Some(Some(by.to_owned()));
        let (claimed, released) = (CLAIMED, RELEASED);
        assert_eq!(of(&[]), Some(None));
        assert_eq!(of(&[(claimed, "slc_1")]), held("slc_1"));
        let twice = [(claimed, "slc_1"), (claimed, "slc_1"), (released, "slc_1")];
        assert_eq!(of(&twice), held("slc_1"));
        assert_eq!(of(&[twice[0], twice[2]]), Some(None));
        let next = [twice[0], twice[2], (claimed, "slc_2")];
        assert_eq!(of(&next), held("slc_2"));
        for odd in [
            &[(released, "slc_1")][..],
            &[(claimed, "slc_1"), (claimed, "slc_2")],
            &[(claimed, "slc_1"), (released, "slc_2")],
            &[("checkout.sell-list.sale-renamed", "slc_1")],
        ] {
            assert_eq!(of(odd), None, "{odd:?}");
        }
    }

    #[test]
    fn a_claim_of_another_list_or_version_makes_no_sense() {
        for (name, other) in [
            ("sellerAccountId", json!("acc_2")),
            ("sellListVersion", json!(8)),
            ("sellListVersion", json!("7")),
            ("confirmationId", Value::Null),
        ] {
            let mut event = stored(CLAIMED, "slc_1");
            event.payload[name] = other;
            assert_eq!(SALE.holder(&[event]), None, "{name}");
        }
    }
}
