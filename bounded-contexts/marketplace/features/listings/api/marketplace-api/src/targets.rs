//! What a seller accepted each listing to be offered for, on Marketplace and on each channel:
//! `readAcceptedListingTargetPrices` of `target-runtime.ts`.

use crate::{listing, refused};
use chase_sets_api_mounts::{Answer, Failed, coerce, rows};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{Fact, js};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// The longest question that is read, and the most listings asked about in one.
const LONGEST: usize = 512_000;
const MOST: usize = 500;

/// A listing with more events than this is not read.
const MOST_EVENTS: usize = 10_000;

/// Where a price is for.
#[derive(Debug, PartialEq)]
enum Target {
    Marketplace,
    Channel(String),
}

impl Target {
    /// `listingPriceTargetKey`
    fn key(&self) -> String {
        match self {
            Self::Marketplace => "native-marketplace".into(),
            Self::Channel(connection) => format!("channel-connection:{connection}"),
        }
    }

    /// The one an event names, or a caller. Nothing may be said beside it.
    fn of(value: &Value) -> Option<Self> {
        let value = value.as_object()?;
        match value.get("kind")?.as_str()? {
            "native-marketplace" if value.len() == 1 => Some(Self::Marketplace),
            "channel-connection" if value.len() == 2 => {
                Some(Self::Channel(identity(value.get("connectionId")?)?))
            }
            _ => None,
        }
    }

    fn told(&self) -> Value {
        match self {
            Self::Marketplace => json!({ "kind": "native-marketplace" }),
            Self::Channel(connection) => {
                json!({ "kind": "channel-connection", "connectionId": connection })
            }
        }
    }
}

/// An id, without the space around it.
fn identity(value: &Value) -> Option<String> {
    let id = js::trim(value.as_str()?);
    (1..=200)
        .contains(&js::zod_length(id))
        .then(|| id.to_owned())
}

/// `readAcceptedListingTargetPricesSchema`, over the text of a query.
fn asked(query: &str) -> Option<Vec<(String, Target)>> {
    if js::length(query) > LONGEST || query.starts_with('\u{feff}') {
        return None;
    }
    let Value::Array(targets) = coerce::parse(query.as_bytes())? else {
        return None;
    };
    if targets.len() > MOST {
        return None;
    }
    let targets = targets.iter().map(|asked| {
        let asked = asked.as_object().filter(|asked| asked.len() == 2)?;
        Some((
            identity(asked.get("listingId")?)?,
            Target::of(asked.get("target")?)?,
        ))
    });
    targets.collect()
}

/// `acceptedTargetPrices` and `channelActivations` of a listing.
#[derive(Default)]
struct Prices {
    accepted: HashMap<String, Value>,
    activations: HashMap<String, Value>,
    revision: usize,
}

impl Prices {
    /// None for an event that does not say what it is about.
    fn of(history: &[Fact]) -> Option<Self> {
        let mut prices = Self::default();
        for fact in history {
            let data = &fact.payload;
            match fact.kind.as_str() {
                "marketplace.listing.created" => prices = Self::default(),
                "marketplace.listing.target-price-accepted" => {
                    let price = data.get("acceptedTargetPrice")?;
                    let target = Target::of(price.get("target")?)?;
                    prices.accepted.insert(target.key(), price.clone());
                }
                "marketplace.listing.channel-activated" => {
                    let connection = data.get("connectionId")?.as_str()?.to_owned();
                    let revision = data.get("targetPriceRevision").cloned();
                    prices
                        .activations
                        .insert(connection, revision.unwrap_or_default());
                }
                _ => {}
            }
        }
        prices.revision = history.len();
        Some(prices)
    }

    fn told(&self, listing: &str, target: &Target) -> Value {
        let activation = match target {
            Target::Marketplace => None,
            Target::Channel(connection) => self.activations.get(connection),
        };
        let mut told = Map::new();
        for (name, value) in [
            ("listingId", listing.into()),
            ("target", target.told()),
            (
                "acceptedTargetPrice",
                json!(self.accepted.get(&target.key())),
            ),
            ("activationRevision", json!(activation)),
            ("listingRevision", self.revision.into()),
        ] {
            told.insert(name.into(), value);
        }
        Value::Object(told)
    }
}

/// `GET /account/listings/target-prices`: every price that was asked for, or none.
pub async fn read(db: &Pool, account: &str, targets: Option<&str>) -> Answer {
    let Some(asked) = asked(targets.unwrap_or("[]")) else {
        return refused(StatusCode::BAD_REQUEST, "invalid_input");
    };
    match prices(db, account, &asked).await {
        Ok(items) => {
            let count = items.len();
            Answer::ok(json!({ "items": items, "count": count, "complete": true }))
        }
        // Whatever keeps one from being read is told alike.
        Err(_) => refused(StatusCode::CONFLICT, "target_read_refused"),
    }
}

async fn prices(
    db: &Pool,
    account: &str,
    asked: &[(String, Target)],
) -> Result<Vec<Value>, Failed> {
    let mut read: HashMap<&str, Prices> = HashMap::new();
    let mut items = Vec::with_capacity(asked.len());
    for (id, target) in asked {
        if !read.contains_key(id.as_str()) {
            let owned = listing::owned(db, id, account, Some(MOST_EVENTS)).await?;
            let owned = owned.ok_or_else(|| Failed("a listing is not the caller's".into()))?;
            let prices = Prices::of(&owned.history.facts);
            read.insert(id, prices.ok_or_else(rows::unread)?);
        }
        items.push(read[id.as_str()].told(id, target));
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::listing::tests::{created, facts};

    fn channel(connection: &str) -> Target {
        Target::Channel(connection.into())
    }

    #[test]
    fn a_question_is_read_as_a_whole() {
        assert_eq!(asked("[]"), Some(vec![]));
        let given = json!([
            { "target": { "kind": "native-marketplace" }, "listingId": " lst_1 " },
            { "listingId": "lst_2", "target": { "connectionId": " con_1", "kind": "channel-connection" } },
        ]);
        let wanted = vec![
            ("lst_1".to_owned(), Target::Marketplace),
            ("lst_2".to_owned(), channel("con_1")),
        ];
        assert_eq!(asked(&given.to_string()), Some(wanted));
        let native = json!({ "kind": "native-marketplace" });
        let one = json!({ "listingId": "lst_1", "target": native });
        for refused in [
            json!({}),
            json!(["lst_1"]),
            json!([{ "listingId": "lst_1" }]),
            json!([{ "listingId": " ", "target": native }]),
            json!([{ "listingId": 1, "target": native }]),
            json!([{ "listingId": "l".repeat(201), "target": native }]),
            json!([{ "listingId": "lst_1", "target": native, "accountId": "acc_2" }]),
            json!([{ "listingId": "lst_1", "target": { "kind": "elsewhere" } }]),
            json!([{ "listingId": "lst_1", "target": { "kind": "channel-connection" } }]),
            json!([{ "listingId": "lst_1", "target": { "kind": "native-marketplace", "connectionId": "con_1" } }]),
            json!(vec![one.clone(); 501]),
        ] {
            assert_eq!(asked(&refused.to_string()), None);
        }
        assert_eq!(
            asked(&json!(vec![one; 500]).to_string()).unwrap().len(),
            500
        );
        for refused in ["", "[", "\u{feff}[]"] {
            assert_eq!(asked(refused), None, "{refused:?}");
        }
        assert_eq!(
            asked(&format!("[{}]", " ".repeat(LONGEST - 2))),
            Some(vec![])
        );
        assert_eq!(asked(&format!("[{}]", " ".repeat(LONGEST - 1))), None);
    }

    #[test]
    fn a_target_has_the_last_price_accepted_for_it() {
        let accepted = |amount: &str, target: Value| {
            let price = json!({ "priceAmount": amount, "target": target });
            (
                "target-price-accepted",
                json!({ "schemaVersion": 1, "acceptedTargetPrice": price }),
            )
        };
        let native = || json!({ "kind": "native-marketplace" });
        let on = |id: &str| json!({ "kind": "channel-connection", "connectionId": id });
        let activated = json!({ "schemaVersion": 1, "connectionId": "con_1", "targetPriceRevision": 1, "allocationRevision": 4 });
        let history = facts(&[
            accepted("1.00", native()),
            ("created", created()),
            accepted("2.00", on("con_1")),
            ("channel-activated", activated),
            accepted("3.00", on("con_1")),
            accepted("4.00", on("con_2")),
        ]);
        let prices = Prices::of(&history).unwrap();
        let told = |target: Target| {
            let told = prices.told("lst_1", &target);
            js::stringify(&told)
        };
        assert_eq!(
            told(channel("con_1")),
            r#"{"listingId":"lst_1","target":{"kind":"channel-connection","connectionId":"con_1"},"acceptedTargetPrice":{"priceAmount":"3.00","target":{"kind":"channel-connection","connectionId":"con_1"}},"activationRevision":1,"listingRevision":6}"#
        );
        assert!(told(channel("con_2")).contains(r#""activationRevision":null"#));
        assert_eq!(
            told(Target::Marketplace),
            r#"{"listingId":"lst_1","target":{"kind":"native-marketplace"},"acceptedTargetPrice":null,"activationRevision":null,"listingRevision":6}"#
        );
        assert!(Prices::of(&facts(&[("target-price-accepted", json!({}))])).is_none());
    }
}
