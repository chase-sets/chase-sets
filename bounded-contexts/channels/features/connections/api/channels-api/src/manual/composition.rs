//! What a run is made of: for each change that a seller took, the row of their Staged inventory it is for and what
//! that row becomes. `composeTcgplayerReservation` of `tcgplayer-csv/domain/composition.ts`.

use crate::{Row, column, count, safe, text};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_desired_state_runner::link::withdrawn;
use chase_sets_channels_live_export_snapshot_runner::links::parse;
use chase_sets_channels_outbound_operations_runner::postgres::reserve::{Reservation, Taken};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// `snapshotPreservedPlaceholder`: what stands for a value that only TCGplayer knows, and is in no file.
pub const PLACEHOLDER: &str = "chase-sets:snapshot-preserved:tcgplayer";
const QUANTITY: &str = "Add to Quantity";
const PRICE: &str = "TCG Marketplace Price";

/// The rows of a Staged inventory, by their key.
#[derive(Default)]
pub struct Basis {
    pub id: String,
    pub generation: i64,
    rows: HashMap<String, Vec<Card>>,
}

/// One of them: a card in a condition.
struct Card {
    condition: Option<String>,
    total: i64,
    pending: i64,
    price: Option<i64>,
    cells: Map<String, Value>,
}

impl Basis {
    pub fn of(id: String, generation: i64) -> Self {
        Self {
            id,
            generation,
            ..Self::default()
        }
    }

    pub fn add(&mut self, mut row: Row) -> Result<(), Failed> {
        let condition = match column(&row, "condition_text")? {
            Value::Null => None,
            _ => Some(text(&row, "condition_text")?.to_owned()),
        };
        let price = match column(&row, "price_amount_minor")? {
            Value::Null => None,
            _ => Some(count(&row, "price_amount_minor")?),
        };
        let total = count(&row, "total_quantity")?;
        let pending = count(&row, "pending_quantity_delta")?;
        let key = text(&row, "external_key")?.to_owned();
        let Some(Value::Object(cells)) = row.remove("reference_columns") else {
            return Err(rows::unread());
        };
        self.rows.entry(key).or_default().push(Card {
            condition,
            total,
            pending,
            price,
            cells,
        });
        Ok(())
    }
}

/// The TCGplayer listing that each channel listing is linked to.
pub type Links = HashMap<String, Option<String>>;

/// `linkedTcgplayerExternalKeys`: the rows that a run can change.
pub fn keys(links: &Links) -> Vec<&str> {
    let links = links.values().filter_map(Option::as_deref);
    let mut keys: Vec<&str> = links.filter_map(|link| Some(parse(link)?.0)).collect();
    keys.sort_unstable();
    keys.dedup();
    keys
}

/// The rows of a run, as its event names them.
pub fn members(taken: &Reservation, links: &Links, basis: &Basis) -> Result<Vec<Value>, Failed> {
    let mut members = Vec::with_capacity(taken.taken.len());
    for (ordinal, one) in taken.taken.iter().enumerate() {
        let link = links.get(&one.channel_listing).and_then(Option::as_deref);
        let mut named = json!({
            "operationId": one.operation,
            "attemptId": one.attempt,
            "claimGeneration": one.generation,
            "reservationId": taken.id,
            "channelListingId": one.channel_listing,
            "listingId": one.listing,
            "desiredStateSequence": one.sequence,
            "listingRevision": one.revision,
            "payloadDigest": one.digest,
            "ordinal": ordinal,
        });
        if let (Some(named), Value::Object(more)) =
            (named.as_object_mut(), member(one, link, basis)?)
        {
            named.extend(more);
        }
        members.push(named);
    }
    Ok(members)
}

/// What a card is to have.
struct Target {
    quantity: f64,
    price: f64,
    is_usd: bool,
}

/// `readTarget`. None is a listing that was withdrawn, of which nobody knows the price any more.
fn target(payload: &Value) -> Result<Option<Target>, Failed> {
    if payload["kind"] == "draft" {
        let draft = &payload["draft"];
        let number = |value: &Value| value.as_f64().ok_or_else(rows::unread);
        return Ok(Some(Target {
            quantity: number(&draft["quantity"])?,
            price: number(&draft["price"]["amountMinor"])?,
            is_usd: draft["price"]["currency"] == "USD",
        }));
    }
    Ok(
        withdrawn(&payload["delist"]).map(|(amount, currency)| Target {
            quantity: 0.0,
            price: amount as f64,
            is_usd: currency == "USD",
        }),
    )
}

/// `composeOperation`, but for what names the change.
fn member(one: &Taken, link: Option<&str>, basis: &Basis) -> Result<Value, Failed> {
    // Only the TCGplayer listing it is linked to says which row is this one.
    let Some(link) = link else {
        return Ok(refused("provider-product-reference-unlinked", None, None));
    };
    let Some((key, condition)) = parse(link) else {
        return Ok(refused("provider-reference-wrong-family", None, None));
    };
    let of_key = basis.rows.get(key).into_iter().flatten();
    let mut cards = of_key.filter(|card| card.condition.as_deref() == condition);
    let refused = |reason, card| Ok(refused(reason, Some(key), card));
    let card = match (cards.next(), cards.next()) {
        (Some(card), None) => card,
        (None, _) => return refused("staged-basis-row-absent", None),
        (Some(_), Some(_)) => return refused("condition-identity-ambiguous", None),
    };
    let Some(target) = target(&one.payload)? else {
        return refused("price-unresolvable", None);
    };
    let of_card = Some((basis, card));
    if card.pending != 0 {
        return refused("staged-pending-delta-unknown", of_card);
    }
    let Some(price) = card.price else {
        return refused("price-unresolvable", of_card);
    };
    let Some(wanted) = safe(target.price).filter(|price| *price >= 0) else {
        return refused("price-not-cents-exact", of_card);
    };
    if !target.is_usd {
        return refused("currency-not-usd", of_card);
    }
    let quantity = safe(target.quantity).ok_or_else(rows::unread)?;
    let is_met = card.total == quantity && price == wanted;
    let mut told = json!({
        "externalKey": key,
        "conditionText": card.condition,
        "basisSnapshotId": basis.id,
        "basisSnapshotGeneration": basis.generation,
        "basisTotalQuantity": card.total,
        "basisPriceAmountMinor": price,
        "targetQuantity": quantity,
        "targetPriceAmountMinor": wanted,
        "refusalReason": null,
        "mappingDimension": null,
        "mappingSourceKey": null,
        "memberKind": if is_met { "already-satisfied" } else { "composed" },
        "csvRow": null,
    });
    if is_met {
        told["providerAction"] = "not-attempted-already-satisfied".into();
        return Ok(told);
    }
    let mut cells = card.cells.clone();
    cells.insert(QUANTITY.into(), (quantity - card.total).to_string().into());
    // `formatTcgplayerMinorUnits`
    let dollars = format!("{}.{:02}", wanted / 100, wanted % 100);
    cells.insert(PRICE.into(), dollars.into());
    if cells.values().any(|cell| cell == PLACEHOLDER) {
        return Err(Failed("a file would have what only TCGplayer knows".into()));
    }
    told["csvRow"] = cells.into();
    Ok(told)
}

/// `refused` and `refusedFromBasis`
fn refused(reason: &str, key: Option<&str>, card: Option<(&Basis, &Card)>) -> Value {
    json!({
        "memberKind": "refused",
        "externalKey": key,
        "conditionText": card.and_then(|(_, card)| card.condition.as_deref()),
        "basisSnapshotId": card.map(|(basis, _)| &basis.id),
        "basisSnapshotGeneration": card.map(|(basis, _)| basis.generation),
        "basisTotalQuantity": card.map(|(_, card)| card.total),
        "basisPriceAmountMinor": card.and_then(|(_, card)| card.price),
        "targetQuantity": null,
        "targetPriceAmountMinor": null,
        "csvRow": null,
        "refusalReason": reason,
        "mappingDimension": null,
        "mappingSourceKey": null,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINK: &str = "tcgplayer:9:product:7:9:Near Mint";

    fn row(condition: &str, more: Value) -> Row {
        let mut row = json!({
            "external_key": "product:7",
            "condition_text": condition,
            "total_quantity": 2,
            "pending_quantity_delta": 0,
            "price_amount_minor": "125",
            "reference_columns": { "TCGplayer Id": "7", "Add to Quantity": "", "Title": "x" },
        });
        for (name, value) in more.as_object().unwrap() {
            row[name] = value.clone();
        }
        row.as_object().unwrap().clone().into_iter().collect()
    }

    fn basis(rows: Vec<Row>) -> Basis {
        let mut basis = Basis::of("cis_1".into(), 4);
        for row in rows {
            basis.add(row).unwrap();
        }
        basis
    }

    fn two() -> Basis {
        basis(vec![row("Near Mint", json!({})), row("Damaged", json!({}))])
    }

    fn one(more: Value) -> Basis {
        basis(vec![row("Near Mint", more)])
    }

    fn draft(quantity: Value, amount: Value, currency: &str) -> Value {
        json!({ "kind": "draft", "draft": {
            "quantity": quantity, "price": { "amountMinor": amount, "currency": currency },
        } })
    }

    fn made(payload: Value, link: Option<&str>, basis: &Basis) -> Result<Value, Failed> {
        let one = Taken {
            operation: "cop_1".into(),
            attempt: "coa_1".into(),
            generation: 3,
            channel_listing: "chl_1".into(),
            listing: "lst_1".into(),
            sequence: 9,
            revision: 5,
            digest: "d".into(),
            payload,
        };
        let taken = Reservation {
            id: "cor_1".into(),
            lease_expires: String::new(),
            taken: vec![one],
        };
        let links = HashMap::from([("chl_1".into(), link.map(str::to_owned))]);
        Ok(members(&taken, &links, basis)?.remove(0))
    }

    #[test]
    fn a_change_says_what_the_row_becomes() {
        let told = made(draft(json!(5), json!(1005), "USD"), Some(LINK), &two()).unwrap();
        assert_eq!(told["memberKind"], "composed");
        let cells = json!({
            "TCGplayer Id": "7",
            "Add to Quantity": "3",
            "Title": "x",
            "TCG Marketplace Price": "10.05",
        });
        assert_eq!(told["csvRow"], cells);
        assert_eq!(told.as_object().unwrap().len(), 23);

        let met = made(draft(json!(2), json!(125), "USD"), Some(LINK), &two()).unwrap();
        assert_eq!(met["memberKind"], "already-satisfied");
        assert!(met["csvRow"].is_null());
        assert_eq!(met.as_object().unwrap().len(), 24);
    }

    #[test]
    fn a_withdrawn_listing_keeps_its_last_price() {
        let delist = |price: Value| {
            json!({ "kind": "delist", "delist": {
                "channelListingId": "chl_1",
                "listingRevision": 5,
                "lastPublishedPrice": price,
                "lastPublishedQuantity": 2,
                "delistReasons": [],
            } })
        };
        let price = json!({ "amountMinor": 7, "currency": "USD" });
        let told = made(delist(price), Some(LINK), &two()).unwrap();
        assert_eq!(told["csvRow"][QUANTITY], "-2");
        assert_eq!(told["csvRow"][PRICE], "0.07");
        let told = made(delist(json!(null)), Some(LINK), &two()).unwrap();
        assert_eq!(told["refusalReason"], "price-unresolvable");
        assert!(told["basisSnapshotId"].is_null());
    }

    #[test]
    fn a_change_that_no_row_can_take_says_why() {
        let fine = || draft(json!(5), json!(100), "USD");
        let twice = || {
            basis(vec![
                row("Near Mint", json!({})),
                row("Near Mint", json!({})),
            ])
        };
        let of_link = [
            (None, two(), "provider-product-reference-unlinked"),
            (Some("ebay:1"), two(), "provider-reference-wrong-family"),
            (
                Some("tcgplayer:9:product:8:9:Near Mint"),
                two(),
                "staged-basis-row-absent",
            ),
            (
                Some("tcgplayer:9:product:7:0:"),
                two(),
                "staged-basis-row-absent",
            ),
            (Some(LINK), twice(), "condition-identity-ambiguous"),
        ];
        for (link, basis, reason) in of_link {
            let told = made(fine(), link, &basis).unwrap();
            assert_eq!(told["refusalReason"], reason);
            assert!(told["basisSnapshotId"].is_null(), "{reason}");
            assert_eq!(told.as_object().unwrap().len(), 23, "{reason}");
        }
        let pending = one(json!({ "pending_quantity_delta": 1 }));
        let unpriced = one(json!({ "price_amount_minor": null }));
        let of_card = [
            (fine(), pending, "staged-pending-delta-unknown"),
            (fine(), unpriced, "price-unresolvable"),
            (
                draft(json!(5), json!(1.5), "USD"),
                two(),
                "price-not-cents-exact",
            ),
            (
                draft(json!(5), json!(-1), "USD"),
                two(),
                "price-not-cents-exact",
            ),
            (
                draft(json!(5), json!(100), "EUR"),
                two(),
                "currency-not-usd",
            ),
        ];
        for (payload, basis, reason) in of_card {
            let told = made(payload, Some(LINK), &basis).unwrap();
            assert_eq!(told["refusalReason"], reason);
            assert_eq!(told["basisSnapshotId"], "cis_1", "{reason}");
            assert_eq!(told.as_object().unwrap().len(), 23, "{reason}");
        }
        let kept = one(json!({ "reference_columns": { "Title": PLACEHOLDER } }));
        assert!(made(fine(), Some(LINK), &kept).is_err());
    }

    #[test]
    fn only_the_rows_that_are_linked_are_asked_for() {
        let damaged = "tcgplayer:9:product:7:7:Damaged";
        let links = [Some(LINK), None, Some("other"), Some(damaged)];
        let links = links.into_iter().enumerate();
        let links = links.map(|(at, link)| (at.to_string(), link.map(str::to_owned)));
        assert_eq!(keys(&links.collect()), ["product:7"]);
    }
}
