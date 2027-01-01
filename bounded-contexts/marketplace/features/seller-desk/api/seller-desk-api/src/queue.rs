//! One list of everything that waits: `contracts/seller-attention-queue`, in the order that
//! `contracts/seller-desk` gives it.

use chase_sets_api_mounts::{Failed, coerce::encode_uri_component, rows::unread};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Map, Value, json};
use std::cmp::Reverse;

/// `SELLER_ATTENTION_SOURCES`, as far as an item is made from it.
#[derive(Debug)]
pub struct Source {
    pub id: &'static str,
    pub entity: &'static str,
    pub surface: &'static str,
    /// Where an item leads. `{}` is its id.
    pub href: &'static str,
    /// Of two items that are as urgent, the one of the higher source comes first.
    pub priority: u8,
}

/// `SellerAttentionSourceReason`: what is said of a source that has nothing to give. Why is only in the log.
pub const MISSING: &str = "source unavailable";
pub const MISSHAPEN: &str = "source returned a non-conforming item";

pub const SHIP_BY: Source = Source {
    id: "fulfillment-ship-by",
    entity: "shipment",
    surface: "shipment",
    href: "/account/sales/shipments/{}",
    priority: 9,
};
pub const CHANNEL_ORDERS: Source = Source {
    id: "fulfillment-channel-orders",
    entity: "sale-order",
    surface: "shipment",
    href: "/account/sales/shipments",
    priority: 8,
};
pub const PAYOUTS: Source = Source {
    id: "settlement-blocked-payout",
    entity: "payout",
    surface: "payout",
    href: "/account/desk/payouts/{}",
    priority: 7,
};
/// Nothing fills it yet.
pub const DISPUTES: Source = Source {
    id: "dispute-response",
    entity: "sale-order",
    surface: "sale",
    href: "/account/sales/{}",
    priority: 6,
};
pub const IMPORTS: Source = Source {
    id: "inventory-resolution",
    entity: "import-batch",
    surface: "resolution-drawer",
    href: "/account/desk?drawer=resolution-drawer&entity={}",
    priority: 5,
};
pub const CHANNELS: Source = Source {
    id: "channel-action",
    entity: "channel-connection",
    surface: "channel-connection",
    href: "/account/channels/{}",
    priority: 4,
};
pub const OFFERS: Source = Source {
    id: "offer-response",
    entity: "offer",
    surface: "sell-list",
    href: "/account/desk/offers",
    priority: 3,
};
pub const REPRICING: Source = Source {
    id: "pricing-repricing",
    entity: "repricing-policy",
    surface: "repricing-policies",
    href: "/account/desk/repricing",
    priority: 2,
};
pub const LISTINGS: Source = Source {
    id: "listing-action",
    entity: "listing",
    surface: "listing",
    href: "/account/listings/{}",
    priority: 1,
};

/// In the order the contract lists them, which is that of the counts.
pub const SOURCES: [&Source; 9] = [
    &SHIP_BY,
    &CHANNEL_ORDERS,
    &PAYOUTS,
    &IMPORTS,
    &CHANNELS,
    &OFFERS,
    &REPRICING,
    &LISTINGS,
    &DISPUTES,
];

/// The most urgent first, which is also the order of the counts.
pub const SEVERITIES: [&str; 3] = ["critical", "warning", "info"];

impl Source {
    /// `buildSellerAttentionItem`. None of these has a deadline.
    pub fn item(
        &self,
        id: &str,
        severity: &str,
        code: &str,
        params: Value,
        observed_at: &str,
    ) -> Value {
        json!({
            "id": format!("{}:{id}", self.id),
            "source": self.id,
            "entity": self.entity,
            "severity": severity,
            "summary": { "code": code, "params": params },
            "deepLink": {
                "surface": self.surface,
                "href": self.href.replace("{}", &encode_uri_component(id)),
            },
            "dueAt": null,
            "observedAt": observed_at,
        })
    }
}

/// What `isSellerAttentionItem` asks for and a row may lack: since when the item waits.
pub fn is_item(item: &Value) -> bool {
    item["observedAt"]
        .as_str()
        .is_some_and(|since| millis(since).is_ok())
}

/// What a source had, or in fixed words that it has nothing to give.
pub type Loaded = (&'static Source, Result<Vec<Value>, &'static str>);

/// `aggregateSellerAttentionQueue`. A source that could not be read is told as such and takes nothing from
/// the others.
pub fn told(loaded: Vec<Loaded>) -> Result<Value, Failed> {
    let mut by_severity = counts(SEVERITIES);
    let mut by_source = counts(SOURCES.map(|source| source.id));
    let (mut sources, mut found) = (Vec::new(), Vec::new());
    let mut is_degraded = false;
    for (source, items) in loaded {
        let items = match items {
            Ok(items) => items,
            Err(reason) => {
                is_degraded = true;
                sources.push(json!({
                    "id": source.id,
                    "status": "unavailable",
                    "itemCount": 0,
                    "reason": reason,
                }));
                continue;
            }
        };
        sources.push(json!({
            "id": source.id,
            "status": "available",
            "itemCount": items.len(),
        }));
        by_source.insert(source.id.into(), items.len().into());
        for item in items {
            let severity = item["severity"].as_str().ok_or_else(unread)?;
            let rank = SEVERITIES.iter().position(|one| *one == severity);
            let counted = by_severity.get_mut(severity).ok_or_else(unread)?;
            *counted = (counted.as_i64().unwrap_or_default() + 1).into();
            let since = millis(item["observedAt"].as_str().ok_or_else(unread)?)?;
            found.push(((rank, Reverse(source.priority), since), item));
        }
    }
    found.sort_by_key(|(place, _)| *place);
    let items: Vec<Value> = found.into_iter().map(|(_, item)| item).collect();
    Ok(json!({
        "rollup": { "total": items.len(), "bySeverity": by_severity, "bySource": by_source },
        "items": items,
        "sources": sources,
        "degraded": is_degraded,
    }))
}

fn counts<const N: usize>(names: [&str; N]) -> Map<String, Value> {
    names
        .map(|name| (name.to_owned(), 0.into()))
        .into_iter()
        .collect()
}

/// A time of a row or of an event, in milliseconds.
pub fn millis(text: &str) -> Result<i64, Failed> {
    match time::parse(text) {
        Parsed::Ms(at) => Ok(at),
        _ => Err(unread()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EARLY: &str = "2026-12-01T00:00:00.000Z";
    const LATE: &str = "2026-12-02T00:00:00.000Z";

    fn item(source: &Source, id: &str, severity: &str, at: &str) -> Value {
        source.item(id, severity, "code", json!({}), at)
    }

    fn ids(told: &Value) -> Vec<&str> {
        let items = told["items"].as_array().unwrap().iter();
        items.map(|item| item["id"].as_str().unwrap()).collect()
    }

    #[test]
    fn what_is_urgent_comes_first_then_the_source_then_what_waits_longest() {
        let told = told(vec![
            (&LISTINGS, Ok(vec![item(&LISTINGS, "a", "info", EARLY)])),
            (
                &OFFERS,
                Ok(vec![
                    item(&OFFERS, "late", "warning", LATE),
                    item(&OFFERS, "early", "warning", EARLY),
                    item(&OFFERS, "same", "warning", EARLY),
                ]),
            ),
            (
                &CHANNELS,
                Ok(vec![
                    item(&CHANNELS, "b", "warning", LATE),
                    item(&CHANNELS, "c", "critical", LATE),
                ]),
            ),
        ])
        .unwrap();
        assert_eq!(
            ids(&told),
            [
                "channel-action:c",
                "channel-action:b",
                "offer-response:early",
                "offer-response:same",
                "offer-response:late",
                "listing-action:a",
            ]
        );
        assert_eq!(told["rollup"]["total"], 6);
        assert_eq!(
            told["rollup"]["bySeverity"],
            json!({ "critical": 1, "warning": 4, "info": 1 })
        );
        assert_eq!(told["rollup"]["bySource"]["offer-response"], 3);
        assert_eq!(told["rollup"]["bySource"]["dispute-response"], 0);
        assert_eq!(told["degraded"], false);
    }

    #[test]
    fn a_source_that_cannot_be_read_is_told_and_leaves_the_others() {
        let offers = vec![item(&OFFERS, "a", "warning", EARLY)];
        let told = told(vec![(&CHANNELS, Err(MISSING)), (&OFFERS, Ok(offers))]).unwrap();
        assert_eq!(ids(&told), ["offer-response:a"]);
        assert_eq!(
            told["sources"],
            json!([
                {
                    "id": "channel-action",
                    "status": "unavailable",
                    "itemCount": 0,
                    "reason": "source unavailable",
                },
                { "id": "offer-response", "status": "available", "itemCount": 1 },
            ])
        );
        assert_eq!(told["degraded"], true);
    }

    #[test]
    fn an_item_says_since_when_it_waits() {
        assert!(is_item(&item(&OFFERS, "a", "warning", EARLY)));
        for since in ["", "infinity"] {
            assert!(!is_item(&item(&OFFERS, "a", "warning", since)));
        }
    }

    #[test]
    fn an_id_is_escaped_where_it_is_part_of_a_link() {
        let told = item(&IMPORTS, "a b/c", "warning", EARLY);
        assert_eq!(told["id"], "inventory-resolution:a b/c");
        assert_eq!(
            told["deepLink"]["href"],
            "/account/desk?drawer=resolution-drawer&entity=a%20b%2Fc"
        );
        let told = item(&REPRICING, "halt", "warning", EARLY);
        assert_eq!(told["deepLink"]["href"], "/account/desk/repricing");
    }
}
