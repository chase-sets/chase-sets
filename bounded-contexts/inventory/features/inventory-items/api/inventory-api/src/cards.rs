//! What a card can be stocked as: `support/catalog-item-support/route.ts`, and `readIntakeCards` of
//! `stock-intake.ts`.

use crate::{Row, distinct, is_object, keyed, not_found, refused, selection};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const CARD: &str = "SELECT catalog_item_id, language_code, title, subtitle, blueprint_id, status, product_schema, \
        updated_at, card_variant, card_number \
    FROM inventory_catalog_items WHERE catalog_item_id = $1";

pub const CARDS: &str = "SELECT catalog_item_id, status, product_schema \
    FROM inventory_catalog_items WHERE catalog_item_id = ANY($1::text[])";

/// Several items together can hold more than an integer does.
const ON_HAND: &str = "SELECT product_id, SUM(total_quantity)::double precision AS on_hand FROM inventory_items \
    WHERE account_id = $1 AND product_id = ANY($2::text[]) GROUP BY product_id";

const MOST: usize = 100;

pub const NOT_FOUND: &str = "Catalog item not found.";
pub const TOO_MANY: &str = "Ask for at most 100 cards at a time.";

/// `GET /catalog-items/{id}`
pub async fn single(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let Some(mut card) = rows::all(db, CARD, &[Bind::Text(id)]).await?.pop() else {
        return Ok(not_found(NOT_FOUND));
    };
    let schema = card
        .get("product_schema")
        .filter(|schema| is_object(schema));
    let graded = selection::graded(schema).map_err(|_| rows::unread())?;
    if schema.is_none() {
        card.insert("product_schema".into(), Value::Null);
    }
    card.insert("graded_selections".into(), graded.into());
    Ok(Answer::ok(Value::Object(card)))
}

struct Choice {
    product: String,
    told: Row,
}

/// `GET /stock-intake/cards`: the ways to count each active card in, with what is on hand of each.
pub async fn intake(db: &Pool, account: &str, asked: Option<&str>) -> Result<Answer, Failed> {
    let ids = asked.unwrap_or_default().split(',').map(js::trim);
    let told = ways(db, account, distinct(ids.filter(|id| !id.is_empty()))).await?;
    Ok(told.map_or_else(
        |problem| refused(&problem),
        |cards| Answer::ok(json!({ "cards": cards })),
    ))
}

/// `readIntakeCards`, or why there is no telling. Each id is asked about once.
pub async fn ways(
    db: &Pool,
    account: &str,
    ids: Vec<&str>,
) -> Result<Result<Vec<Value>, String>, Failed> {
    if ids.len() > MOST {
        return Ok(Err(TOO_MANY.into()));
    }
    if ids.is_empty() {
        return Ok(Ok(Vec::new()));
    }
    let known = rows::all(db, CARDS, &[Bind::Texts(&ids)]).await?;
    let known = keyed(known, "catalog_item_id")?;
    let mut cards = Vec::new();
    for id in ids {
        let card = known.get(id);
        let Some(card) = card.filter(|card| card["status"] == "active") else {
            continue;
        };
        let schema = card.get("product_schema");
        // A card whose choices cannot be read has no way to be counted in here, like one with two to make.
        let ways = selection::ways(schema).unwrap_or_default();
        match choices(id, schema, ways).map_err(|_| rows::unread())? {
            Ok(choices) => cards.push((id, choices)),
            Err(problem) => return Ok(Err(problem)),
        }
    }
    let products = cards.iter().flat_map(|(_, choices)| choices);
    let products = distinct(products.map(|choice| choice.product.as_str()));
    let stock = match products.as_slice() {
        [] => Vec::new(),
        products => {
            let binds = [Bind::Text(account), Bind::Texts(products)];
            rows::all(db, ON_HAND, &binds).await?
        }
    };
    let stock = keyed(stock, "product_id")?;
    let cards = cards.into_iter().map(|(id, choices)| {
        let choices = choices.into_iter().map(|Choice { product, mut told }| {
            let on_hand = stock.get(&product).map(|row| row["on_hand"].clone());
            told.insert("onHand".into(), on_hand.unwrap_or(Value::from(0)));
            told
        });
        json!({ "catalogItemId": id, "choices": choices.collect::<Vec<_>>() })
    });
    Ok(Ok(cards.collect()))
}

type Choices = Result<Vec<Choice>, String>;

fn choices(
    card: &str,
    schema: Option<&Value>,
    ways: Vec<selection::Way>,
) -> Result<Choices, selection::Misshapen> {
    let mut choices = Vec::new();
    for way in ways {
        let product = match selection::product(card, schema, &way.selection)? {
            Ok(product) => product,
            Err(problem) => return Ok(Err(problem)),
        };
        let told = [
            ("code", way.code),
            ("label", way.label),
            ("selectedOptions", product.selection.into()),
        ];
        choices.push(Choice {
            product: product.id,
            told: told
                .map(|(name, value)| (name.to_owned(), value))
                .into_iter()
                .collect(),
        });
    }
    Ok(Ok(choices))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_choice_is_told_with_the_product_it_is() {
        let card = selection::tests::card();
        let ways = selection::ways(Some(&card)).unwrap();
        let choices = choices("cat_1", Some(&card), ways).unwrap().unwrap();
        let told = choices
            .into_iter()
            .map(|choice| (choice.product, Value::Object(choice.told).to_string()));
        let told: Vec<_> = told.collect();
        assert_eq!(told.len(), 2);
        assert_eq!(told[0].0, "cat_1::form:raw|condition:nm|gone:-|grade:-");
        assert_eq!(
            told[0].1,
            r#"{"code":"NM","label":"Near Mint","selectedOptions":[{"dimensionId":"form","optionId":"raw"},{"dimensionId":"condition","optionId":"nm"}]}"#
        );
    }
}
