//! What a seller has in stock on TCGplayer, from their newest Live export, as far as Inventory has matched it:
//! `connector-feed/read-model/matched-skus.ts`. A card so has a SKU to read prices for while its listing is still a
//! draft, or before it has one.

use crate::{
    configuration::Which, connector::evidence::is_label, inbound::on, manual::bind::Said,
    routes::INVENTORY, text,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, room};
use chase_sets_inventory_channel_sku_read_port::postgres::decided;
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Map, Value};
use std::{collections::HashMap, future::Future};

/// The SKUs of the export, and the seller's own price of each, highest first.
pub const STOCKED: &str = "SELECT sku_id, max(COALESCE(price_amount_minor, 0))::text AS price_minor
     FROM (
       SELECT substring(stored.external_key FROM '^(?:product:)?([1-9][0-9]{0,14})$') AS sku_id,
         stored.price_amount_minor
       FROM channel_inventory_snapshot_rows AS stored
       WHERE stored.total_quantity > 0 AND stored.snapshot_id = (
         SELECT snapshot.snapshot_id FROM channel_inventory_snapshots AS snapshot
         JOIN channel_connections AS connection USING (connection_id)
         WHERE snapshot.connection_id=$1 AND snapshot.surface='live' AND connection.account_id=$2
         ORDER BY snapshot.snapshot_generation DESC LIMIT 1)
     ) AS exported
     WHERE sku_id IS NOT NULL GROUP BY sku_id
     ORDER BY max(COALESCE(price_amount_minor, 0)) DESC, sku_id";
/// How many Inventory is asked for at once. The TypeScript asks for more, and both are told the same.
const AT_ONCE: usize = 1_000;
/// What one SKU comes to here, in bytes.
const SKU: usize = 320;

/// `MatchedSku`
#[derive(Clone, Debug, Default, PartialEq)]
struct Matched {
    item: String,
    sku: String,
    price: String,
    printing: Option<String>,
    language: Option<String>,
}

/// The SKUs in stock that Inventory matched to a card. One that sold out, was ignored or is not settled is not in it.
#[derive(Debug, Default)]
pub struct Stock(Vec<Matched>);

impl Stock {
    /// `readMatchedSkus`. No session of Channels' is held while Inventory is asked.
    pub async fn of(db: &Pool, inventory: &Pool, which: Which<'_>) -> Result<Self, Failed> {
        // As one text, since a store has many.
        let sql = format!(
            "SELECT COALESCE(string_agg(sku_id || ' ' || price_minor, ' '), '') AS skus FROM ({STOCKED}) AS stocked"
        );
        let binds = [Bind::Text(which.id), Bind::Text(which.account)];
        let found = rows::all(db, &sql, &binds).await?;
        let said = text(found.first().ok_or_else(rows::unread)?, "skus")?;
        let mut words = said.split_whitespace().map(str::to_owned);
        let mut skus = Vec::new();
        while let (Some(sku), Some(price)) = (words.next(), words.next()) {
            skus.push((sku, price));
        }
        if skus.is_empty() {
            return Ok(Self::default());
        }
        room::makes(skus.len() * SKU).await?;
        let account = which.account.to_owned();
        let look = async move |handler: &mut Handler<'_>| {
            let mut matched = Vec::with_capacity(skus.len());
            for part in skus.chunks(AT_ONCE) {
                let names: Vec<&str> = part.iter().map(|(sku, _)| &**sku).collect();
                let prices: HashMap<&str, &str> =
                    part.iter().map(|(sku, price)| (&**sku, &**price)).collect();
                for decided in decided(handler, &account, &names).await? {
                    let Some(product) = decided.product else {
                        continue;
                    };
                    let price = *prices.get(&*decided.sku).ok_or(Error::State)?;
                    matched.push(Matched {
                        item: product.item,
                        price: price.to_owned(),
                        sku: decided.sku,
                        printing: decided.printing,
                        language: decided.language,
                    });
                }
            }
            Ok(matched)
        };
        Ok(Self(on(inventory, INVENTORY, look).await?.0))
    }

    /// For a claim, which goes on without what `look` could not read. What was counted for that is given back, also
    /// where there was no room for it, so that the claim's next statements have theirs.
    pub async fn or_none(
        look: impl Future<Output = Result<Self, Failed>>,
        connection: &str,
    ) -> Self {
        let keeps =
            |found: &Result<Self, Failed>| found.as_ref().map_or(0, |stock| stock.0.len() * SKU);
        room::aside(look, keeps).await.unwrap_or_else(|why| {
            tracing::warn!(
                r#type = "channel-connector.without-stock",
                %why,
                connection,
                "A claim went without the SKUs that Inventory matched."
            );
            Self::default()
        })
    }

    /// `matchedSkuColumns`, each as the server writes an array.
    pub fn columns(&self) -> [String; 3] {
        let of: [fn(&Matched) -> &str; 3] = [|one| &one.item, |one| &one.sku, |one| &one.price];
        of.map(|of| Said::list(self.0.iter().map(of).collect()))
    }

    /// `listingsOnlyFor`: the one printing and the one language that a card's listings are needed in. Each is left open
    /// where its SKUs differ in it, or one has no known name.
    pub fn only(&self, item: &str) -> Map<String, Value> {
        let own: Vec<&Matched> = self.0.iter().filter(|one| one.item == item).collect();
        let one = |of: fn(&Matched) -> Option<&str>| {
            let name = of(own.first()?)?;
            let is_one = is_label(name) && own.iter().all(|other| of(other) == Some(name));
            is_one.then(|| name.into())
        };
        let names = [
            ("printing", one(|sku| sku.printing.as_deref())),
            ("language", one(|sku| sku.language.as_deref())),
        ];
        let names = names.into_iter();
        names
            .filter_map(|(name, is)| Some((name.to_owned(), is?)))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::room::{Room, SIZES};
    use serde_json::json;
    use std::time::Duration;

    fn sku(item: &str, sku: &str, printing: Option<&str>, language: Option<&str>) -> Matched {
        Matched {
            item: item.into(),
            sku: sku.into(),
            price: "100".into(),
            printing: printing.map(str::to_owned),
            language: language.map(str::to_owned),
        }
    }

    #[test]
    fn listings_are_asked_for_in_one_printing_only_where_every_sku_has_it() {
        let (foil, normal) = (Some("Holofoil"), Some("Normal"));
        let (english, odd) = (Some("English"), Some("Engl\u{ef}sh"));
        let stock = Stock(vec![
            sku("one", "1", foil, english),
            sku("one", "2", foil, english),
            sku("two", "3", foil, english),
            sku("two", "4", normal, english),
            sku("unknown", "5", foil, None),
            sku("unknown", "6", None, None),
            sku("odd", "7", Some(""), odd),
        ]);
        let only = |item| Value::Object(stock.only(item));
        assert_eq!(
            only("one").to_string(),
            r#"{"printing":"Holofoil","language":"English"}"#
        );
        assert_eq!(only("two"), json!({ "language": "English" }));
        for none in ["unknown", "odd", "another"] {
            assert_eq!(only(none), json!({}), "{none}");
        }
    }

    #[tokio::test]
    async fn a_claim_goes_on_where_the_skus_have_no_room() {
        let room = Room::new(SIZES, Duration::from_millis(50));
        let claim = async {
            let look = async {
                room::makes(SIZES.large + SKU).await?;
                Ok::<_, Failed>(Stock(vec![sku("one", "1", None, None)]))
            };
            let stock = Stock::or_none(look, "connection").await;
            assert!(stock.0.is_empty());
            // What the claim reads after that.
            room::makes(SIZES.small_each / 2).await.is_ok()
        };
        assert!(room.write(claim).await.0);

        let claim = async {
            let look = async {
                room::makes(SIZES.small_each / 2).await?;
                Ok::<_, Failed>(Stock(vec![sku("one", "1", None, None)]))
            };
            Stock::or_none(look, "connection").await.0.len()
        };
        assert_eq!(room.write(claim).await.0, 1);
    }

    #[test]
    fn skus_are_given_by_column() {
        let stock = Stock(vec![sku("a", "1", None, None), sku("b", "2", None, None)]);
        let lists = ["{\"a\",\"b\"}", "{\"1\",\"2\"}", "{\"100\",\"100\"}"];
        assert_eq!(stock.columns(), lists);
        assert_eq!(Stock::default().columns(), ["{}"; 3]);
    }
}
