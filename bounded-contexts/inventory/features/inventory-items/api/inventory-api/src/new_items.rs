//! A new item of a seller's: `POST /items` of `inventory-items/api/route.ts` and `createItem` of its
//! `runtime.ts`.

use crate::{
    acquired::{self, Acquired},
    adjustments::NOT_WHOLE,
    certificates, is_object,
    location_changes::{self, FOUND},
    mutations::{self, Making, Step, Stop, Work, closed, event, text},
    receipt_cost::{self, Cost},
    reductions::{MOST, NOT_VALID},
    selection::{self, Kind, Product},
    stock,
    turnaround::compared,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce, money, rows};
use chase_sets_event_store::{Pool, column, create_id};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

const FIELDS: [&str; 9] = [
    "catalogItemId",
    "selectedOptions",
    "certificationNumber",
    "storageLocationId",
    "totalQuantity",
    "acquisitionCostAmount",
    "acquisitionCostCurrencyCode",
    "receiptCost",
    "acquisitionOccurredAt",
];
const OPTION: [&str; 2] = ["dimensionId", "optionId"];
const CREATED: &str = "inventory.item.created";
/// The family of an item's receipt, whether it is a change or a part of one.
pub const FAMILY: &str = "item-create";

pub const NO_PAIR: &str = "Acquisition cost amount and currency must be supplied together.";
pub const NO_OPTIONS: &str = "Inventory selected options must be an array.";
pub const NO_ID: &str = "Inventory mutation text is required.";
pub const TWICE: &str = "Duplicate selected option dimension.";
/// The TypeScript fails on such an amount.
pub const NO_AMOUNT: &str = "Acquisition cost must be an amount such as 12.50.";
pub const NO_CURRENCY: &str = "Acquisition cost currency must be an uppercase three-letter code.";

pub const PUT_AWAY: &str = "Archived storage locations cannot receive new inventory items.";
pub const NO_CARD: &str = "Catalog item not found.";
pub const NOT_ACTIVE: &str = "Inventory items may only reference active catalog items.";
pub const ONLY_GRADED: &str = "Graded card details are only allowed for graded inventory items.";
pub const NO_DETAILS: &str = "Graded inventory items require graded card details.";
pub const NO_GRADE: &str =
    "Choose a grading company and grade before creating a Graded inventory item.";
pub const NOTHING: &str = "Inventory items require a positive total quantity.";
pub const NOT_THE_COST: &str =
    "An item's cost beside a receipt cost must be what its dearest copy cost.";

const CARD: &str =
    "SELECT status, product_schema FROM inventory_catalog_items WHERE catalog_item_id = $1";

/// The options a body names, as a list or as a text that holds one, where each says nothing else.
fn options(given: &Value) -> Option<Vec<Value>> {
    let options = match given {
        Value::String(text) => serde_json::from_str(text).ok()?,
        given => given.as_array()?.clone(),
    };
    let is_option = |option| closed(option, &OPTION).is_some();
    options.iter().all(is_option).then_some(options)
}

/// What `inventoryMutationBoundary` asks of the options, if a body has any.
pub fn has_options(body: &Map<String, Value>) -> bool {
    let given = body.get("selectedOptions");
    given.is_none_or(|given| options(given).is_some())
}

fn is_accepted(body: &Map<String, Value>) -> bool {
    let cost = body.get("receiptCost");
    let number = body.get("certificationNumber").unwrap_or(&Value::Null);
    has_options(body)
        && cost.is_none_or(|cost| Cost::read(cost).is_some())
        && (number.is_null() || number.is_string())
}

/// Options in the one way an intent writes them.
pub fn ordered(options: &[Value]) -> Result<Vec<Value>, Stop> {
    let ids = options.iter().map(|option| {
        let id = |name: &str| option[name].as_str().map(js::trim);
        OPTION.map(id)
    });
    let mut ids = ids
        .map(|[dimension, option]| Some((dimension?, option?)))
        .collect::<Option<Vec<_>>>()
        .ok_or(Stop::refused(NO_ID))?;
    ids.sort_by(|(a, _), (b, _)| compared(a, b));
    if ids.windows(2).any(|pair| pair[0].0 == pair[1].0) {
        return Err(Stop::refused(TWICE));
    }
    Ok(ids.into_iter().map(option).collect())
}

fn option((dimension, option): (&str, &str)) -> Value {
    json!({ "dimensionId": dimension, "optionId": option })
}

/// The text without the space around it, if there is any.
pub fn optional(text: Option<&str>) -> Option<&str> {
    text.map(js::trim).filter(|text| !text.is_empty())
}

/// `normalizeGradedCardDetails`: a graded card as an event tells it.
pub fn tidied(card: &Value) -> Value {
    if card.is_null() {
        return Value::Null;
    }
    let words = |of: &Value, name: &str| Value::from(optional(of[name].as_str()));
    let trimmed = |name: &str| Value::from(card[name].as_str().map(js::trim));
    let mut population = card["population"].clone();
    if population.is_object() {
        for name in ["source", "asOf"] {
            population[name] = words(&population, name);
        }
    }
    let descriptors = card["conditionDescriptors"].as_array();
    let descriptors = descriptors.into_iter().flatten();
    let descriptors = descriptors.filter_map(|word| optional(word.as_str()));
    json!({
        "gradingCompany": trimmed("gradingCompany"),
        "grade": trimmed("grade"),
        "certificationNumber": words(card, "certificationNumber"),
        "population": population,
        "conditionDescriptors": crate::distinct(descriptors),
    })
}

/// The same as an intent tells it, which does not say in what order its descriptors were written.
pub fn intended(card: &Value) -> Value {
    let mut card = tidied(card);
    if let Some(words) = card
        .get_mut("conditionDescriptors")
        .and_then(Value::as_array_mut)
    {
        let said = |word: &Value| word.as_str().unwrap_or_default().to_owned();
        words.sort_by(|a, b| compared(&said(a), &said(b)));
    }
    card
}

/// What each copy was bought for.
#[derive(Clone, Debug, PartialEq)]
pub struct Price {
    pub cents: i64,
    /// As it was written.
    pub currency: String,
}

#[derive(Debug)]
struct Asked {
    card: String,
    options: Vec<Value>,
    /// None where a body says nothing of a certificate, not even that there is none.
    number: Option<Option<String>>,
    place: String,
    quantity: i64,
    price: Option<Price>,
    cost: Option<Cost>,
    acquired: Acquired,
}

impl Asked {
    /// In the order the route and the intent look at it, which decides what a body with several
    /// faults is told.
    fn read(body: &Value) -> Result<Self, Stop> {
        let no_text = || Failed("a field that has no text".into());
        let given = |name: &str| body.get(name).filter(|given| !given.is_null());
        let words = |name: &str| coerce::text(given(name)).ok_or_else(no_text);
        let filled = |name: &str| {
            let is_filled = |text: &String| !js::trim(text).is_empty();
            words(name).map(|text| Some(text).filter(is_filled))
        };

        let card = words("catalogItemId")?;
        let place = words("storageLocationId")?;
        let zero = json!(0);
        let quantity = given("totalQuantity").unwrap_or(&zero);
        let quantity = coerce::number(quantity).ok_or_else(no_text)?;
        let amount = filled("acquisitionCostAmount")?;
        let currency = filled("acquisitionCostCurrencyCode")?;
        let written = acquired::written(body.get("acquisitionOccurredAt"))?;

        let price = match (amount, currency) {
            (Some(amount), Some(currency)) => Some((amount, currency)),
            (None, None) => None,
            _ => return Err(Stop::refused(NO_PAIR)),
        };
        let options = body.get("selectedOptions").and_then(options);
        let options = options.ok_or(Stop::refused(NO_OPTIONS))?;
        ordered(&options)?;
        let quantity = whole(&json!(quantity)).ok_or(Stop::refused(NOT_WHOLE))?;
        if quantity < 0 {
            return Err(Stop::refused(NOT_VALID));
        }
        let price = price.map(|(amount, currency)| {
            let cents = receipt_cost::unsigned(&amount).ok_or(Stop::refused(NO_AMOUNT))?;
            Ok::<_, Stop>(Price { cents, currency })
        });
        let number = body.get("certificationNumber").map(Value::as_str);
        Ok(Self {
            card,
            options,
            number: number.map(|number| number.map(str::to_owned)),
            place,
            quantity,
            price: price.transpose()?,
            cost: body.get("receiptCost").and_then(Cost::read),
            acquired: Acquired::read(written)?,
        })
    }

    fn intent(&self, account: &str) -> Result<Value, Stop> {
        let of = [account, &self.card, &self.place];
        let mut intent = intent(of, &self.options, self.quantity, &self.acquired)?;
        if let Some(price) = &self.price {
            intent["acquisitionCostAmount"] = money::amount(price.cents).into();
            intent["acquisitionCostCurrencyCode"] = js::trim(&price.currency).into();
        }
        if let Some(number) = optional(self.number()) {
            intent["certificationNumber"] = number.into();
        }
        if let Some(cost) = &self.cost {
            intent["receiptCost"] = cost.intent();
        }
        Ok(intent)
    }

    fn number(&self) -> Option<&str> {
        self.number.as_ref()?.as_deref()
    }
}

/// `normalizeInventoryMutationIntent` of an item nobody says more of.
fn intent(
    [account, card, place]: [&str; 3],
    options: &[Value],
    quantity: i64,
    acquired: &Acquired,
) -> Result<Value, Stop> {
    Ok(json!({
        "accountId": js::trim(account),
        "catalogItemId": js::trim(card),
        "selectedOptions": ordered(options)?,
        "gradedCard": null,
        "storageLocationId": js::trim(place),
        "totalQuantity": quantity,
        "acquisitionCostAmount": null,
        "acquisitionCostCurrencyCode": null,
        "acquisitionOccurrence": acquired.intent(),
        "itemIdOverride": null,
    }))
}

/// `POST /items`
pub async fn create(dbs: [&Pool; 2], call: Call) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let named = call.header(mutations::NAMED);
    let (attempt, body) = match mutations::asked(call.body, named, &FIELDS, is_accepted).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let asked = match Asked::read(&body) {
        Ok(asked) => asked,
        Err(stop) => return stop.answer(),
    };
    let account = &caller.account_id;
    let mut making = Making::new(dbs, &caller, call.trace, Some(&attempt), &call.commits, 0);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = add(&mut work, account, &asked).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    match done.await {
        Ok(told) => {
            let told =
                json!({ "id": told["itemId"], "version": told["version"], "status": "created" });
            Ok(Answer::new(StatusCode::CREATED, told))
        }
        Err(stop) => stop.answer(),
    }
}

async fn add(work: &mut Work<'_>, account: &str, asked: &Asked) -> Result<Value, Stop> {
    let step = Step {
        path: "",
        family: FAMILY,
        target: "draft",
        intent: asked.intent(account)?,
    };
    if let Some(told) = work.accept(&step).await? {
        return Ok(told);
    }
    open_place(work, account, &asked.place).await?;
    let (product, kind) = product(work, &asked.card, &asked.options, NOT_ACTIVE).await?;
    let graded = graded(kind, asked.number.as_ref().map(Option::as_deref))?;
    let item = Item {
        card: &asked.card,
        product: &product,
        graded: &graded,
        place: &asked.place,
        quantity: asked.quantity,
        price: asked.price.as_ref(),
        cost: asked.cost.as_ref(),
        acquired: &asked.acquired,
    };
    let told = store(work, account, &create_id("inv"), &item).await?;
    work.complete(&step, &told).await?;
    Ok(told)
}

/// Refuses a place that is not the seller's, or that is put away.
pub async fn open_place(work: &mut Work<'_>, account: &str, place: &str) -> Result<(), Stop> {
    let of = [text(&place), text(&account)];
    let places = work.session().query(FOUND, &of).await?;
    let found = places.first();
    if column(found.ok_or(Stop::refused(location_changes::NOT_FOUND))?, 0)? {
        return Err(Stop::refused(PUT_AWAY));
    }
    Ok(())
}

/// The product that options make of an active card, and whether it is a graded one.
pub async fn product(
    work: &mut Work<'_>,
    card: &str,
    options: &[Value],
    not_active: &'static str,
) -> Result<(Product, Kind), Stop> {
    let schema = schema(work, card, not_active).await?;
    product_of(card, schema.as_ref(), options)
}

/// What Catalog says there is to choose of an active card.
pub async fn schema(
    work: &mut Work<'_>,
    card: &str,
    not_active: &'static str,
) -> Result<Option<Value>, Stop> {
    let cards = work.session().query(CARD, &[text(&card)]).await?;
    let row = cards.first().ok_or(Stop::refused(NO_CARD))?;
    let status: String = column(row, 0)?;
    if status != "active" {
        return Err(Stop::refused(not_active));
    }
    let schema: Option<Value> = column(row, 1)?;
    Ok(schema.filter(is_object))
}

/// As [`product`], of a card with this schema.
pub fn product_of(
    card: &str,
    schema: Option<&Value>,
    options: &[Value],
) -> Result<(Product, Kind), Stop> {
    let unread = |_| rows::unread();
    let product = selection::product(card, schema, options).map_err(unread)?;
    let product = product.map_err(Stop::refused)?;
    let kind = selection::kind(schema, &product.selection).map_err(unread)?;
    Ok((product, kind))
}

/// `createItemGradedCard`: a card's company and grade are those of its options, and a seller adds no
/// more than its number.
pub fn graded(kind: Kind, number: Option<Option<&str>>) -> Result<Value, Stop> {
    let given = optional(number.flatten());
    match kind {
        Kind::Raw if given.is_some() => Err(Stop::refused(ONLY_GRADED)),
        Kind::Raw => Ok(Value::Null),
        Kind::Unsupported => Err(Stop::refused(NO_DETAILS)),
        Kind::Graded { .. } if number.is_none() => Err(Stop::refused(NO_DETAILS)),
        Kind::Graded {
            company: Some(company),
            grade: Some(grade),
        } => Ok(json!({
            "gradingCompany": company,
            "grade": grade,
            "certificationNumber": given,
            "population": null,
            "conditionDescriptors": [],
        })),
        Kind::Graded { .. } => Err(Stop::refused(NO_GRADE)),
    }
}

/// An item as it comes into stock.
pub struct Item<'a> {
    card: &'a str,
    product: &'a Product,
    graded: &'a Value,
    place: &'a str,
    quantity: i64,
    price: Option<&'a Price>,
    cost: Option<&'a Cost>,
    acquired: &'a Acquired,
}

impl<'a> Item<'a> {
    /// One of which nobody says when it was bought and for how much.
    pub fn untold(
        [card, place]: [&'a str; 2],
        product: &'a Product,
        graded: &'a Value,
        quantity: i64,
        acquired: &'a Acquired,
    ) -> Self {
        Self {
            card,
            product,
            graded,
            place,
            quantity,
            price: None,
            cost: None,
            acquired,
        }
    }

    /// The same with what its dearest copy cost, and what all of them did.
    pub fn bought(self, price: Option<&'a Price>, cost: Option<&'a Cost>) -> Self {
        Self {
            price,
            cost,
            ..self
        }
    }

    /// What is asked for where the item has its id already.
    pub fn intent(&self, account: &str, id: &str) -> Result<Value, Stop> {
        let of = [account, self.card, self.place];
        let mut intent = intent(of, &self.product.selection, self.quantity, self.acquired)?;
        intent["gradedCard"] = intended(self.graded);
        intent["itemIdOverride"] = id.into();
        Ok(intent)
    }

    /// `CreateInventoryItem` of `decideInventoryItem`
    pub fn payload(&self, account: &str, id: &str, now: i64) -> Result<Value, Stop> {
        if self.quantity < 1 {
            return Err(Stop::refused(NOTHING));
        }
        if self.quantity > MOST {
            return Err(Stop::refused(NOT_VALID));
        }
        let occurrence = self.acquired.fact(now)?;
        let price = self.price.filter(|price| {
            let code = price.currency.as_bytes();
            code.len() == 3 && code.iter().all(u8::is_ascii_uppercase)
        });
        if price.is_none() && self.price.is_some() {
            return Err(Stop::refused(NO_CURRENCY));
        }
        let each = price.map(|price| Cost::Unit {
            currency: price.currency.clone(),
            cents: price.cents,
        });
        let cost = self.cost.or(each.as_ref()).unwrap_or(&Cost::Unknown);
        let receipt = cost.fact(self.quantity);
        let cents = |price: &Price| price.cents.to_string();
        // The dearest copies come first in a receipt that is not below zero.
        let is_the_cost = price.is_none_or(|price| {
            receipt["currencyCode"] == price.currency.as_str()
                && receipt["allocation"][0]["unitCents"].as_str() == Some(cents(price).as_str())
        });
        if !is_the_cost {
            return Err(Stop::refused(NOT_THE_COST));
        }
        let options = self.product.selection.iter().map(|chosen| {
            let [dimension, chosen] = OPTION.map(|name| chosen[name].as_str().unwrap_or_default());
            option((js::trim(dimension), js::trim(chosen)))
        });
        Ok(json!({
            "itemId": id,
            "accountId": account,
            "catalogItemId": js::trim(self.card),
            "productId": self.product.id,
            "selectedOptions": options.collect::<Vec<_>>(),
            "gradedCard": tidied(self.graded),
            "storageLocationId": js::trim(self.place),
            "totalQuantity": self.quantity,
            "acquisitionCostAmount": price.map(|price| money::amount(price.cents)),
            "acquisitionCostCurrencyCode": price.map(|price| price.currency.as_str()),
            "acquisitionOccurrence": occurrence,
            "receipt": receipt,
        }))
    }
}

/// Puts an item in stock that no stream has yet.
pub async fn store(
    work: &mut Work<'_>,
    account: &str,
    id: &str,
    item: &Item<'_>,
) -> Result<Value, Stop> {
    let payload = item.payload(account, id, acquired::clock()?)?;
    stock::close(work, account, id).await?;
    certificates::claim(work, account, id, &payload["gradedCard"]).await?;
    let version = work
        .append(stock::stream(id), 0, event(CREATED, payload))
        .await?;
    Ok(json!({ "itemId": id, "version": version }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-27T12:00:00Z
    const NOW: i64 = 1_798_372_800_000;

    fn body(more: &Value) -> Value {
        let mut body = json!({
            "catalogItemId": " cat_1", "storageLocationId": "loc_1", "totalQuantity": "2",
            "selectedOptions": [{ "dimensionId": "b", "optionId": " y " }, { "dimensionId": " a", "optionId": "x" }],
        });
        let fields = body.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        body
    }

    fn read(more: &Value) -> Result<Asked, Stop> {
        Asked::read(&body(more))
    }

    #[test]
    fn a_body_names_its_options_and_nothing_else() {
        let is_accepted = |more: Value| is_accepted(body(&more).as_object().unwrap());
        assert!(is_accepted(json!({})));
        let text = r#" [{"dimensionId":"a","optionId":"x"}] "#;
        for more in [
            json!({ "selectedOptions": text }),
            json!({ "selectedOptions": [{}] }),
            json!({ "certificationNumber": null, "receiptCost": { "kind": "unknown" } }),
        ] {
            assert!(is_accepted(more.clone()), "{more}");
        }
        for more in [
            json!({ "selectedOptions": null }),
            json!({ "selectedOptions": {} }),
            json!({ "selectedOptions": "" }),
            json!({ "selectedOptions": "{}" }),
            json!({ "selectedOptions": [null] }),
            json!({ "selectedOptions": [{ "dimensionId": "a", "optionId": "x", "label": "X" }] }),
            json!({ "certificationNumber": 12 }),
            json!({ "receiptCost": null }),
        ] {
            assert!(!is_accepted(more.clone()), "{more}");
        }
    }

    #[test]
    fn a_body_is_refused_for_its_first_fault() {
        let said = |more: &Value| match read(more) {
            Err(Stop::Refused(message)) => message,
            other => panic!("{more}: {other:?}"),
        };
        for (more, message) in [
            (
                json!({ "acquisitionOccurredAt": 1, "acquisitionCostAmount": "1" }),
                acquired::NO_TEXT,
            ),
            (
                json!({ "acquisitionCostAmount": "x", "selectedOptions": [{}] }),
                NO_PAIR,
            ),
            (
                json!({ "acquisitionCostAmount": " ", "acquisitionCostCurrencyCode": "USD" }),
                NO_PAIR,
            ),
            (
                json!({ "selectedOptions": [{ "dimensionId": "a" }] }),
                NO_ID,
            ),
            (
                json!({ "selectedOptions": [
                    { "dimensionId": "a", "optionId": "x" }, { "dimensionId": "a ", "optionId": "y" },
                ], "totalQuantity": 0.5 }),
                TWICE,
            ),
            (json!({ "totalQuantity": 0.5 }), NOT_WHOLE),
            (json!({ "totalQuantity": "two" }), NOT_WHOLE),
            (json!({ "totalQuantity": -1 }), NOT_VALID),
            (
                json!({ "acquisitionCostAmount": "-1", "acquisitionCostCurrencyCode": "USD",
                    "acquisitionOccurredAt": "soon" }),
                NO_AMOUNT,
            ),
            (
                json!({ "acquisitionOccurredAt": "soon" }),
                acquired::NO_INSTANT,
            ),
        ] {
            assert_eq!(said(&more), message, "{more}");
        }
        let mut none = body(&json!({}));
        none.as_object_mut().unwrap().remove("selectedOptions");
        assert!(matches!(Asked::read(&none), Err(Stop::Refused(said)) if said == NO_OPTIONS));
        assert!(matches!(
            read(&json!({ "catalogItemId": { "toString": 1 } })),
            Err(Stop::Failed(_))
        ));
    }

    #[test]
    fn an_intent_is_written_in_one_way() {
        let more = json!({
            "certificationNumber": " 12 ", "acquisitionCostAmount": 1.5, "acquisitionCostCurrencyCode": " usd",
            "receiptCost": { "kind": "unknown" }, "acquisitionOccurredAt": "",
        });
        let told = read(&more).unwrap().intent("acc_1 ").unwrap();
        let wanted = json!({
            "certificationNumber": "12",
            "accountId": "acc_1",
            "catalogItemId": "cat_1",
            "selectedOptions": [{ "dimensionId": "a", "optionId": "x" }, { "dimensionId": "b", "optionId": "y" }],
            "gradedCard": null,
            "storageLocationId": "loc_1",
            "totalQuantity": 2,
            "acquisitionCostAmount": "1.50",
            "acquisitionCostCurrencyCode": "usd",
            "acquisitionOccurrence": { "kind": "unknown" },
            "receiptCost": { "kind": "unknown" },
            "itemIdOverride": null,
        });
        assert_eq!(told, wanted);
        let told = read(&json!({ "certificationNumber": " " })).unwrap();
        let told = told.intent("acc_1").unwrap();
        assert!(told.get("certificationNumber").is_none() && told.get("receiptCost").is_none());
        assert!(told["acquisitionCostAmount"].is_null());
    }

    #[test]
    fn a_graded_card_is_the_one_its_options_name() {
        let psa = |grade: Option<&str>| Kind::Graded {
            company: Some("PSA".into()),
            grade: grade.map(str::to_owned),
        };
        let refused = |message| Err(Stop::refused(message));
        assert_eq!(graded(Kind::Raw, None), Ok(Value::Null));
        assert_eq!(graded(Kind::Raw, Some(Some(" "))), Ok(Value::Null));
        assert_eq!(graded(Kind::Raw, Some(Some("1"))), refused(ONLY_GRADED));
        assert_eq!(graded(Kind::Unsupported, Some(None)), refused(NO_DETAILS));
        assert_eq!(graded(psa(None), None), refused(NO_DETAILS));
        assert_eq!(graded(psa(None), Some(None)), refused(NO_GRADE));
        let card = |number: Value| {
            json!({
                "gradingCompany": "PSA", "grade": "10", "certificationNumber": number, "population": null,
                "conditionDescriptors": [],
            })
        };
        let ten = |number| graded(psa(Some("10")), Some(number));
        assert_eq!(ten(None), Ok(card(Value::Null)));
        assert_eq!(ten(Some(" 12 ")), Ok(card("12".into())));
    }

    #[test]
    fn a_card_is_told_without_the_space_around_its_words() {
        let card = json!({
            "gradingCompany": " PSA", "grade": "10 ", "certificationNumber": " ",
            "population": { "populationAtGrade": 1, "populationHigher": null, "source": " pop ", "asOf": "" },
            "conditionDescriptors": ["b ", "a", " ", "b"],
        });
        let told = tidied(&card);
        assert_eq!(
            told.to_string(),
            concat!(
                r#"{"gradingCompany":"PSA","grade":"10","certificationNumber":null,"#,
                r#""population":{"populationAtGrade":1,"populationHigher":null,"source":"pop","asOf":null},"#,
                r#""conditionDescriptors":["b","a"]}"#
            )
        );
        assert_eq!(intended(&card)["conditionDescriptors"], json!(["a", "b"]));
        assert_eq!(intended(&Value::Null), Value::Null);
    }

    #[test]
    fn an_item_costs_what_its_dearest_copy_cost() {
        let product = Product {
            id: "cat_1::".into(),
            selection: vec![json!({ "dimensionId": "form ", "optionId": "raw" })],
        };
        let payload = |more: Value| {
            let asked = read(&more).unwrap();
            let item = Item {
                card: &asked.card,
                product: &product,
                graded: &Value::Null,
                place: &asked.place,
                quantity: asked.quantity,
                price: asked.price.as_ref(),
                cost: asked.cost.as_ref(),
                acquired: &asked.acquired,
            };
            item.payload("acc_1", "inv_1", NOW)
        };
        let priced = |amount: &str, currency: &str, cost: Option<Value>| {
            let mut more =
                json!({ "acquisitionCostAmount": amount, "acquisitionCostCurrencyCode": currency });
            if let Some(cost) = cost {
                more["receiptCost"] = cost;
            }
            payload(more)
        };
        assert_eq!(
            priced("1.5", "USD", None).unwrap().to_string(),
            concat!(
                r#"{"itemId":"inv_1","accountId":"acc_1","catalogItemId":"cat_1","productId":"cat_1::","#,
                r#""selectedOptions":[{"dimensionId":"form","optionId":"raw"}],"gradedCard":null,"#,
                r#""storageLocationId":"loc_1","totalQuantity":2,"acquisitionCostAmount":"1.50","#,
                r#""acquisitionCostCurrencyCode":"USD","acquisitionOccurrence":{"kind":"unknown"},"#,
                r#""receipt":{"quantity":2,"status":"actual","currencyCode":"USD","totalCents":"300","#,
                r#""allocation":[{"quantity":2,"unitCents":"150"}]}}"#
            )
        );
        let total = json!({ "kind": "estimated", "currencyCode": "USD", "totalAmount": "2.99" });
        let split = priced("1.50", "USD", Some(total.clone())).unwrap();
        assert_eq!(split["receipt"]["totalCents"], "299");
        let refused = |message: &'static str| Err(Stop::refused(message));
        assert_eq!(
            priced("1.49", "USD", Some(total.clone())),
            refused(NOT_THE_COST)
        );
        assert_eq!(priced("1.50", "EUR", Some(total)), refused(NOT_THE_COST));
        let unknown = json!({ "kind": "unknown" });
        assert_eq!(priced("1.50", "USD", Some(unknown)), refused(NOT_THE_COST));
        assert_eq!(priced("1.50", "usd", None), refused(NO_CURRENCY));
        assert_eq!(priced("1.50", "USD ", None), refused(NO_CURRENCY));
        assert_eq!(payload(json!({ "totalQuantity": 0 })), refused(NOTHING));
        assert_eq!(
            payload(json!({ "totalQuantity": MOST + 1 })),
            refused(NOT_VALID)
        );
        let late = json!({ "acquisitionOccurredAt": "2027-01-01T00:00:00Z" });
        assert_eq!(payload(late), refused(acquired::TOO_LATE));
    }
}
