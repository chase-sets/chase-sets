//! Where an account has things sent:
//! `shipping-addresses/domain/domain.ts`.

use crate::{
    address_checks::{self, Asked},
    owners::{ARCHIVED, Invalid, PLACED, REPLACED, Refused, USUAL, event},
};
use chase_sets_event_store::NewEvent;
use chase_sets_projection_runner::time;
use serde_json::{Map, Value, json};

/// The addresses of an account, in the order they were added.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Book {
    places: Vec<Place>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct Place {
    id: String,
    is_usual: bool,
    is_archived: bool,
    updated_at: String,
    label: String,
    /// As its events say it.
    address: Map<String, Value>,
}

impl Book {
    /// `evolveShippingAddressBook`, of an event that is one of its kind. Every one names the account.
    pub fn take(&mut self, account: &str, kind: &str, payload: &Value) -> Result<(), Invalid> {
        let kind = kind.strip_prefix("identity.shipping-address.");
        let text = |name: &str| payload[name].as_str().map(str::to_owned);
        let id = text("shippingAddressId").ok_or(Invalid)?;
        let is_new = kind == Some("added");
        let place = self.places.iter().find(|place| place.id == id);
        let is_in_place = match place {
            None => is_new,
            Some(place) => !is_new && !place.is_archived,
        };
        if payload["accountId"].as_str() != Some(account) || !is_in_place {
            return Err(Invalid);
        }
        let is_usual = payload["isDefault"] == true;
        let label = || text("label").unwrap_or_default();
        let address = || payload["address"].as_object().cloned().unwrap_or_default();
        match kind {
            Some("added") => {
                self.places.push(Place {
                    id: id.clone(),
                    is_usual,
                    is_archived: false,
                    updated_at: text("addedAt").ok_or(Invalid)?,
                    label: label(),
                    address: address(),
                });
                if is_usual {
                    self.choose(&id);
                }
            }
            Some("updated") => {
                self.touch(&id, text("updatedAt"), |place| {
                    place.is_usual = is_usual;
                    place.label = label();
                    // What an event leaves out stays.
                    place.address.extend(address());
                })?;
            }
            Some("default-set") if place.is_some_and(|place| !place.is_usual) => {
                self.touch(&id, text("setAt"), |place| place.is_usual = true)?;
            }
            Some("archived") => {
                let (next, at) = (text("promotedDefaultShippingAddressId"), text("archivedAt"));
                if !id.starts_with("adr_") || next.as_deref() != self.next(&id) {
                    return Err(Invalid);
                }
                self.touch(&id, at.clone(), |place| {
                    place.is_archived = true;
                    place.is_usual = false;
                })?;
                if let Some(next) = next {
                    self.touch(&next, at, |place| place.is_usual = true)?;
                }
            }
            _ => return Err(Invalid),
        }
        Ok(())
    }

    /// Changes one. When it is the usual one from then on, no other is.
    fn touch(
        &mut self,
        id: &str,
        at: Option<String>,
        change: impl FnOnce(&mut Place),
    ) -> Result<(), Invalid> {
        let at = at.ok_or(Invalid)?;
        let mut places = self.places.iter_mut();
        let place = places.find(|place| place.id == id).ok_or(Invalid)?;
        place.updated_at = at;
        change(place);
        let is_usual = place.is_usual;
        if is_usual {
            self.choose(id);
        }
        Ok(())
    }

    /// `applyDefaultSelection`
    fn choose(&mut self, id: &str) {
        for place in &mut self.places {
            place.is_usual = !place.is_archived && place.id == id;
        }
    }

    /// Which one is the usual one when this is given up, if this is it now: `newestActiveFallback`.
    fn next(&self, id: &str) -> Option<&str> {
        let place = self.places.iter().find(|place| place.id == id)?;
        let others = self.places.iter();
        let others = others.filter(|other| !other.is_archived && other.id != id);
        let newest = others.reduce(|newest, other| {
            let is_newer = order(&other.updated_at) > order(&newest.updated_at);
            if is_newer { other } else { newest }
        });
        let newest = newest.filter(|_| place.is_usual);
        newest.map(|place| place.id.as_str())
    }

    /// Whether one was given up. None for one the account never had.
    pub fn is_archived(&self, id: &str) -> Option<bool> {
        self.place(id).ok().map(|place| place.is_archived)
    }

    /// One that is still used.
    fn place(&self, id: &str) -> Result<&Place, Refused> {
        let mut places = self.places.iter();
        places.find(|place| place.id == id).ok_or(Refused::State)
    }

    /// `AddShippingAddress`. The first one that is used is the usual one.
    pub fn added(
        &self,
        account: &str,
        id: &str,
        asked: &Asked,
        now: i64,
    ) -> Result<NewEvent, Refused> {
        if self.place(id).is_ok() {
            return Err(Refused::State);
        }
        let is_first = self.places.iter().all(|place| place.is_archived);
        let (label, address) = asked.kept().map_err(Refused::Missing)?;
        let added = json!({
            "accountId": account,
            "shippingAddressId": id,
            "label": label,
            "address": address,
            "isDefault": asked.is_usual || is_first,
            "addedAt": at(now)?,
        });
        Ok(event(PLACED, added))
    }

    /// `UpdateShippingAddress`. The usual one stays that.
    pub fn updated(
        &self,
        account: &str,
        id: &str,
        asked: &Asked,
        now: i64,
    ) -> Result<NewEvent, Refused> {
        let place = self.place(id)?;
        if place.is_archived {
            return Err(Refused::State);
        }
        let (label, address) = asked.kept().map_err(Refused::Missing)?;
        let updated = json!({
            "accountId": account,
            "shippingAddressId": id,
            "label": label,
            "address": address,
            "isDefault": asked.is_usual || place.is_usual,
            "updatedAt": at(now)?,
        });
        Ok(event(REPLACED, updated))
    }

    /// Whether one is already as an event of it says, whenever its address was checked.
    pub fn is_so(&self, id: &str, updated: &NewEvent) -> Result<bool, Refused> {
        let (place, updated) = (self.place(id)?, &updated.payload);
        let address = Value::Object(place.address.clone());
        let address = address_checks::kept_again(&address).map_err(Refused::Missing)?;
        Ok(address_checks::are_same(&updated["address"], &address)
            && updated["label"] == place.label.as_str()
            && updated["isDefault"] == place.is_usual)
    }

    /// `SetDefaultShippingAddress`
    pub fn chosen(&self, account: &str, id: &str, now: i64) -> Result<Option<NewEvent>, Refused> {
        let place = self.place(id)?;
        if place.is_archived {
            return Err(Refused::State);
        }
        let chosen = json!({ "accountId": account, "shippingAddressId": id, "setAt": at(now)? });
        Ok((!place.is_usual).then(|| event(USUAL, chosen)))
    }

    /// `ArchiveShippingAddress`
    pub fn archived(&self, account: &str, id: &str, now: i64) -> Result<Option<NewEvent>, Refused> {
        let place = self.place(id)?;
        let archived = json!({
            "accountId": account,
            "shippingAddressId": id,
            "promotedDefaultShippingAddressId": self.next(id),
            "archivedAt": at(now)?,
        });
        Ok((!place.is_archived).then(|| event(ARCHIVED, archived)))
    }
}

fn at(now: i64) -> Result<String, Refused> {
    time::iso(now).ok_or(Refused::State)
}

/// Times as `localeCompare` puts them, which is not the order of their bytes.
fn order(time: &str) -> impl Ord {
    let rank = |c: char| "-:.+0123456789TZ".find(c);
    time.chars().map(rank).collect::<Vec<_>>()
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_798_416_000_000;

    fn place(account: &str, id: &str, is_usual: bool, day: u8) -> (&'static str, Value) {
        let added = json!({
            "accountId": account,
            "shippingAddressId": id,
            "isDefault": is_usual,
            "addedAt": format!("2026-12-{day:02}T00:00:00.000Z"),
        });
        ("added", added)
    }

    fn archived(id: &str, next: Option<&str>) -> (&'static str, Value) {
        let archived = json!({
            "accountId": "acc_1",
            "shippingAddressId": id,
            "promotedDefaultShippingAddressId": next,
            "archivedAt": "2026-12-20T00:00:00.000Z",
        });
        ("archived", archived)
    }

    fn told(events: &[(&str, Value)]) -> Result<Book, Invalid> {
        let mut book = Book::default();
        for (kind, payload) in events {
            book.take(
                "acc_1",
                &format!("identity.shipping-address.{kind}"),
                payload,
            )?;
        }
        Ok(book)
    }

    fn three() -> Vec<(&'static str, Value)> {
        vec![
            place("acc_1", "adr_1", true, 3),
            place("acc_1", "adr_2", false, 5),
            place("acc_1", "adr_3", false, 5),
        ]
    }

    #[test]
    fn the_newest_other_place_follows_the_usual_one() {
        let book = told(&three()).unwrap();
        let event = book.archived("acc_1", "adr_1", NOW).unwrap().unwrap();
        assert_eq!(event.kind, ARCHIVED);
        let told_of = json!({
            "accountId": "acc_1",
            "shippingAddressId": "adr_1",
            "promotedDefaultShippingAddressId": "adr_2",
            "archivedAt": "2026-12-28T00:00:00.000Z",
        });
        assert_eq!(event.payload, told_of);
        let other = book.archived("acc_1", "adr_2", NOW).unwrap().unwrap();
        assert_eq!(
            other.payload["promotedDefaultShippingAddressId"],
            Value::Null
        );
        let mut events = three();
        events.push(archived("adr_1", Some("adr_2")));
        let book = told(&events).unwrap();
        assert_eq!(book.chosen("acc_1", "adr_2", NOW), Ok(None));
        assert_eq!(book.archived("acc_1", "adr_1", NOW), Ok(None));
        assert_eq!(book.chosen("acc_1", "adr_1", NOW), Err(Refused::State));
        let alone = told(&three()[..1]).unwrap();
        let last = alone.archived("acc_1", "adr_1", NOW).unwrap().unwrap();
        assert_eq!(
            last.payload["promotedDefaultShippingAddressId"],
            Value::Null
        );
    }

    /// An address as somebody asks for it, checked at some time.
    fn asked(label: &str, city: &str, is_usual: bool, checked_at: &str) -> Asked {
        let address = address_checks::address(|name| match name {
            "city" => city.into(),
            "company" | "line2" | "phone" | "email" => String::new(),
            name => format!(" {name} "),
        });
        let verification = json!({
            "status": "verified",
            "source": "easypost:test",
            "checkedAt": checked_at,
            "messages": [],
        });
        Asked {
            label: Some(label.into()),
            checked: chase_sets_easypost::choice::Judged {
                address,
                verification,
            },
            is_usual,
        }
    }

    #[test]
    fn a_place_is_added_and_changed_to_what_was_asked_for() {
        const EARLIER: &str = "2026-12-20T00:00:00.000Z";
        let mut book = Book::default();
        let home = asked("", "Austin", false, EARLIER);
        let first = book.added("acc_1", "adr_1", &home, NOW).unwrap();
        // The first one is the usual one, whatever was asked for.
        assert_eq!(
            (first.kind, &first.payload["isDefault"]),
            (PLACED, &json!(true))
        );
        assert_eq!(first.payload["label"], "name - Austin, STATE");
        assert_eq!(first.payload["address"]["line1"], "line1");
        book.take("acc_1", PLACED, &first.payload).unwrap();
        assert_eq!(
            book.added("acc_1", "adr_1", &home, NOW),
            Err(Refused::State)
        );
        let second = book.added("acc_1", "adr_2", &home, NOW).unwrap();
        assert_eq!(second.payload["isDefault"], false);

        // Another time of the same check changes nothing, and everything else does.
        let updated = |asked: &Asked| book.updated("acc_1", "adr_1", asked, NOW).unwrap();
        let again = updated(&asked(" ", "Austin", false, "2026-12-27T00:00:00.000Z"));
        assert_eq!(
            (again.kind, &again.payload["isDefault"]),
            (REPLACED, &json!(true))
        );
        assert_eq!(book.is_so("adr_1", &again), Ok(true));
        for other in [
            asked("Shop", "Austin", false, EARLIER),
            asked("", "Dallas", false, EARLIER),
        ] {
            assert_eq!(book.is_so("adr_1", &updated(&other)), Ok(false));
        }
        let nowhere = book.updated("acc_1", "adr_1", &asked("", " ", false, EARLIER), NOW);
        assert_eq!(
            nowhere,
            Err(Refused::Missing(("city", "City is required.")))
        );
        assert_eq!(
            book.updated("acc_1", "adr_2", &home, NOW),
            Err(Refused::State)
        );
        let (kind, payload) = archived("adr_1", None);
        let kind = format!("identity.shipping-address.{kind}");
        let mut over = book.clone();
        over.take("acc_1", &kind, &payload).unwrap();
        assert_eq!(
            over.updated("acc_1", "adr_1", &home, NOW),
            Err(Refused::State)
        );
        // With none in use the next one is the usual one.
        let next = over.added("acc_1", "adr_2", &home, NOW).unwrap();
        assert_eq!(next.payload["isDefault"], true);
    }

    #[test]
    fn one_place_is_the_usual_one() {
        let book = told(&three()).unwrap();
        let event = book.chosen("acc_1", "adr_3", NOW).unwrap().unwrap();
        assert_eq!(event.kind, USUAL);
        let mut book = book;
        book.take("acc_1", USUAL, &event.payload).unwrap();
        let usual = |book: &Book| -> Vec<bool> {
            let places = book.places.iter();
            places.map(|place| place.is_usual).collect()
        };
        assert_eq!(usual(&book), [false, false, true]);
        let (kind, added) = place("acc_1", "adr_5", true, 1);
        let kind = format!("identity.shipping-address.{kind}");
        book.take("acc_1", &kind, &added).unwrap();
        assert_eq!(usual(&book), [false, false, false, true]);
        for unknown in ["adr_4", ""] {
            assert_eq!(book.chosen("acc_1", unknown, NOW), Err(Refused::State));
            assert_eq!(book.archived("acc_1", unknown, NOW), Err(Refused::State));
        }
    }

    #[test]
    fn a_history_no_account_has_decides_nothing() {
        let set = json!({
            "accountId": "acc_1",
            "shippingAddressId": "adr_1",
            "setAt": "2026-12-20T00:00:00.000Z",
        });
        for more in [
            place("acc_2", "adr_4", false, 1),
            place("acc_1", "adr_1", false, 1),
            ("default-set", set.clone()),
            archived("adr_1", None),
            archived("adr_1", Some("adr_3")),
            archived("adr_2", Some("adr_1")),
            archived("adr_4", None),
            ("moved", set.clone()),
        ] {
            let mut events = three();
            events.push(more);
            assert_eq!(told(&events), Err(Invalid), "{}", events.last().unwrap().0);
        }
        assert_eq!(told(&[("default-set", set)]), Err(Invalid));
        let mut again = three();
        again.extend([archived("adr_2", None), archived("adr_2", None)]);
        assert_eq!(told(&again), Err(Invalid));
    }

    /// As `["2026-12-05T00:00:00Z", …].sort((a, b) => a.localeCompare(b))` has them.
    #[test]
    fn times_are_in_the_order_of_a_dictionary() {
        let times = [
            "2026-12-05T00:00:00-05:00",
            "2026-12-05T00:00:00.5Z",
            "2026-12-05T00:00:00+02:00",
            "2026-12-05T00:00:00Z",
            "2026-12-05T00:00:01Z",
        ];
        assert!(times.is_sorted_by_key(|time| order(time)));
    }
}
