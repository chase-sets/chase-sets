//! What a seller has at eBay to list with: their business policies and their locations, as eBay lists them
//! now (`setup-listing.ts`).

use crate::Stop;
use chase_sets_api_mounts::Failed;
use chase_sets_channels_ebay::Ebay;
use chase_sets_channels_ebay_setup_check_runner::{
    material::{KINDS, Kind, Listed, Locations},
    problems::LOCATION,
};
use chase_sets_event_store::room;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::time::{Instant, timeout_at};

/// The most bytes one answer may have.
const ANSWER: usize = 1_048_576;
/// How much more an answer takes once it is read.
const READ: usize = 8;
/// The most pages of locations that are asked for.
const PAGES: usize = 50;
/// No answer, or one that is no list.
const FAILED: &str = "request-failed";

/// Everything eBay listed in full.
#[derive(Default)]
pub struct Lists {
    /// What can be used, by what it is.
    pub known: HashMap<&'static str, Listed>,
    items: HashMap<&'static str, Vec<Value>>,
}

impl Lists {
    /// Asks eBay for all four, one after the other. Those that do not come whole in this time are left out.
    pub async fn read(ebay: &Ebay, token: &str, within: Duration) -> Result<Self, Stop> {
        let asks = Asks {
            ebay,
            token,
            until: Instant::now() + within,
        };
        let mut lists = Self::default();
        for kind in &KINDS {
            if let Some((known, items)) = asks.policies(kind).await? {
                lists.known.insert(kind.name, known);
                lists.items.insert(kind.name, items);
            }
        }
        if let Some((known, items)) = asks.locations().await? {
            lists.known.insert(LOCATION, known);
            lists.items.insert(LOCATION, items);
        }
        Ok(lists)
    }

    pub fn are_whole(&self) -> bool {
        self.known.len() == KINDS.len() + 1
    }

    pub fn policy(&self, kind: &Kind, id: &str) -> Option<&Value> {
        self.item(kind.name, kind.id, id)
    }

    pub fn location(&self, key: &str) -> Option<&Value> {
        self.item(LOCATION, Locations::ID, key)
    }

    fn item(&self, kind: &str, member: &str, id: &str) -> Option<&Value> {
        let mut items = self.items.get(kind)?.iter();
        items.find(|item| item[member] == id)
    }

    /// As its seller is shown it.
    pub fn told(mut self) -> Value {
        let mut told = Map::new();
        let kinds = KINDS.iter().map(|kind| (kind.name, kind.name));
        for (name, kind) in kinds.chain([("locations", LOCATION)]) {
            let list = match self.items.remove(kind) {
                Some(items) => json!({ "status": "complete", "items": items }),
                None => json!({ "status": "incomplete", "items": [] }),
            };
            told.insert(name.into(), list);
        }
        Value::Object(told)
    }
}

type List = Option<(Listed, Vec<Value>)>;

struct Asks<'a> {
    ebay: &'a Ebay,
    token: &'a str,
    until: Instant,
}

impl Asks<'_> {
    async fn policies(&self, kind: &Kind) -> Result<List, Stop> {
        let page = match self.page(&kind.path()).await? {
            Ok(page) => page,
            Err(why) => return Ok(unread(kind.name, why, None)),
        };
        let Some(known) = kind.listed(&page) else {
            return Ok(unread(kind.name, UNEXPECTED, Some(&page)));
        };
        Ok(Some((known, kind.items(page))))
    }

    async fn locations(&self) -> Result<List, Stop> {
        const NAME: &str = "locations";
        let (mut locations, mut items) = (Locations::default(), Vec::new());
        for _ in 0..PAGES {
            let page = match self.page(&locations.path()).await? {
                Ok(page) => page,
                Err(why) => return Ok(unread(NAME, why, None)),
            };
            let Some(is_last) = locations.take(&page) else {
                return Ok(unread(NAME, UNEXPECTED, Some(&page)));
            };
            items.extend(Locations::items(page));
            if is_last {
                return Ok(Some((locations.listed, items)));
            }
        }
        Ok(unread(NAME, "too-many-pages", None))
    }

    /// The object eBay answers with, or why there is none.
    async fn page(&self, path: &str) -> Result<Result<Value, &'static str>, Stop> {
        let asked = async {
            let reply = self.ebay.get(path, self.token).await.ok_or(FAILED)?;
            if reply.status() == 401 {
                return Err("authentication-denied");
            }
            if reply.elsewhere() {
                return Err(FAILED);
            }
            if !reply.ok() {
                return Err("provider-unavailable");
            }
            let body = reply.body(ANSWER).await;
            body.map_err(|_| "invalid-provider-response")
        };
        let body = match timeout_at(self.until, asked).await {
            Ok(Ok(body)) => body,
            Ok(Err(why)) => return Ok(Err(why)),
            Err(_) => return Ok(Err(FAILED)),
        };
        let room = room::makes(body.len() * READ).await;
        room.map_err(|why| Stop::Failed(Failed::from(why)))?;
        Ok(
            match serde_json::from_str(&String::from_utf8_lossy(&body)).map(as_javascript) {
                Ok(page @ Value::Object(_)) => Ok(page),
                Ok(_) => Err(FAILED),
                Err(_) => Err("invalid-provider-response"),
            },
        )
    }
}

const UNEXPECTED: &str = "unexpected-answer";

/// The same with every number as JavaScript writes it, which has no other than doubles.
fn as_javascript(value: Value) -> Value {
    serde_json::from_str(&js::stringify(&value)).unwrap_or(value)
}

/// Logs why a list is missing. It names the members of eBay's answer and never what they say, which
/// describes the seller.
fn unread(list: &str, reason: &str, page: Option<&Value>) -> List {
    let members = page.and_then(Value::as_object).map(|page| {
        let mut names: Vec<_> = page.keys().collect();
        names.sort();
        let names = names.into_iter().take(20);
        let names = names.map(|name| name.chars().take(40).collect::<String>());
        names.collect::<Vec<_>>().join(",")
    });
    tracing::warn!(
        list,
        reason,
        members,
        "A list of a seller's at eBay could not be read."
    );
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_ebay_says_is_told_as_javascript_reads_it() {
        let given = serde_json::from_str(r#"{"b":1.0,"a":[1e2,0.5,-0.0,"1.0"]}"#).unwrap();
        let told = as_javascript(given).to_string();
        assert_eq!(told, r#"{"b":1,"a":[100,0.5,0,"1.0"]}"#);
    }

    #[test]
    fn a_list_that_did_not_come_is_told_as_such() {
        let mut lists = Lists::default();
        assert!(!lists.are_whole());
        let policy = json!({ "paymentPolicyId": "p" });
        lists.items.insert("payment", vec![policy.clone()]);
        assert_eq!(lists.policy(&KINDS[1], "p"), Some(&policy));
        assert_eq!(lists.policy(&KINDS[1], "q"), None);
        assert_eq!(lists.policy(&KINDS[0], "p"), None);
        assert_eq!(lists.location("p"), None);
        let none = json!({ "status": "incomplete", "items": [] });
        let told = json!({
            "fulfillment": none,
            "payment": { "status": "complete", "items": [policy] },
            "return": none,
            "locations": none,
        });
        assert_eq!(lists.told(), told);
    }
}
