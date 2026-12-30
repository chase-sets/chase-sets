//! The stock behind a listing that names a card and no item: `POST /items/listing-stock/ensure` of
//! `inventory-items/api/route.ts` and `ensureListingStock` of its `runtime.ts`.

use crate::{
    acquired::Acquired,
    adjustments::{self, FAILED, NOT_WHOLE},
    digest,
    location_changes::{self, ADDRESS, NEEDED, Place},
    mutations::{self, Making, Step, Stop, Work, closed, text},
    new_items::{self, Item},
    reductions::NOT_VALID,
    selection::{Kind, Product},
    stock,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce};
use chase_sets_event_store::{Pool, Row, Type, column};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

const FIELDS: [&str; 7] = [
    "catalogItemId",
    "selectedOptions",
    "gradedCard",
    "quantity",
    "quantityCap",
    "shipFromCode",
    "shipFromAddress",
];
const GRADED: [&str; 5] = [
    "gradingCompany",
    "grade",
    "certificationNumber",
    "population",
    "conditionDescriptors",
];
const POPULATION: [&str; 4] = ["populationAtGrade", "populationHigher", "source", "asOf"];

/// Where such stock is kept.
pub const NAME: &str = "Listing stock";
pub const DESCRIPTION: &str = "Auto-managed stock backing standard marketplace listings.";
pub const CODE: &str = "LISTING-STOCK";

pub const NO_SNAPSHOT: &str = "Graded card snapshot is invalid.";
pub const NOT_ACTIVE: &str = "Listing stock may only reference active catalog items.";
pub const ONLY_GRADED: &str = "Graded card details are only allowed for graded listing stock.";
pub const ANOTHER_GRADE: &str =
    "Graded card details must name the selected grading company and grade.";
pub const NO_ADDRESS: &str = "Ship-from address is required before creating listing stock.";
pub const NO_PLACE: &str = "Listing stock location could not be loaded.";
pub const IS_THERE: &str = "Inventory item has already been created.";

const PLACES: &str = "SELECT storage_location_id, name, ship_from_code, ship_from_address \
    FROM inventory_storage_locations \
    WHERE account_id = $1 AND is_archived = false ORDER BY is_archived ASC, name ASC";
const PLACE: &str = "SELECT storage_location_id, name, ship_from_code, ship_from_address \
    FROM inventory_storage_locations WHERE storage_location_id = $1 AND account_id = $2";
/// The row has the address as it was given, and the event without the space around its parts.
const ADDRESSED: &str = "UPDATE inventory_storage_locations \
    SET ship_from_address = $2::text::jsonb, updated_at = now() WHERE storage_location_id = $1";
/// `getInventoryItemForListingStock`, where the first id is the preferred one. What there is of the
/// item, its own events say.
const LISTED: &str = "SELECT item_id FROM inventory_items \
    WHERE account_id = $1 AND item_id = ANY($2::text[]) AND catalog_catalog_item_id = $3 AND product_id = $4 \
        AND selected_options = $5::text::jsonb AND graded_card IS NOT DISTINCT FROM $6::text::jsonb \
        AND storage_location_id = $7 ORDER BY array_position($2::text[], item_id) LIMIT 1";

/// What `inventoryMutationBoundary` asks of a body.
fn is_accepted(body: &Map<String, Value>) -> bool {
    let is_closed = |given: Option<&Value>, known: &[&str]| {
        given.is_none_or(|given| given.is_null() || closed(given, known).is_some())
    };
    let card = body.get("gradedCard");
    let population = card.and_then(|card| card.get("population"));
    new_items::has_options(body)
        && is_closed(body.get("shipFromAddress"), &ADDRESS)
        && is_closed(card, &GRADED)
        && is_closed(population, &POPULATION)
}

/// The options that have both an id of what they are and one of what they choose. They are not looked
/// for in a text here.
fn options(given: Option<&Value>) -> Option<Vec<Value>> {
    let mut options = Vec::new();
    for given in given.and_then(Value::as_array).into_iter().flatten() {
        let dimension = coerce::text(given.get("dimensionId"))?;
        let option = coerce::text(given.get("optionId"))?;
        if !dimension.is_empty() && !option.is_empty() {
            options.push(json!({ "dimensionId": dimension, "optionId": option }));
        }
    }
    Some(options)
}

/// A field a card may leave out, where only none is told as well.
fn nullable(of: &Value, name: &str) -> Option<Value> {
    match of.get(name) {
        None | Some(Value::Null) => Some(Value::Null),
        Some(text) => text.is_string().then(|| text.clone()),
    }
}

/// `gradedCardSnapshotSchema`, of a card that has no other fields. None for one that is not whole.
fn snapshot(card: &Value) -> Option<Value> {
    let words = |name: &str| card.get(name).filter(|word| word.is_string()).cloned();
    let count = |of: &Value, name: &str| match of.get(name)? {
        Value::Null => Some(Value::Null),
        count => whole(count).filter(|count| *count >= 0).map(Value::from),
    };
    let population = match card.get("population") {
        None | Some(Value::Null) => Value::Null,
        Some(of) => json!({
            "populationAtGrade": count(of, "populationAtGrade")?,
            "populationHigher": count(of, "populationHigher")?,
            "source": nullable(of, "source")?,
            "asOf": nullable(of, "asOf")?,
        }),
    };
    let descriptors = card.get("conditionDescriptors")?;
    let is_words = descriptors.as_array()?.iter().all(Value::is_string);
    is_words.then_some(json!({
        "gradingCompany": words("gradingCompany")?,
        "grade": words("grade")?,
        "certificationNumber": nullable(card, "certificationNumber")?,
        "population": population,
        "conditionDescriptors": descriptors,
    }))
}

/// `parseShipFromAddress`: an address as it is written, once it has all it cannot do without. The
/// outer none is a part that has no text.
fn address(given: Option<&Value>) -> Option<Value> {
    let Some(given) = given.filter(|given| given.is_object()) else {
        return Some(Value::Null);
    };
    for name in NEEDED {
        if js::trim(&coerce::text(given.get(name))?).is_empty() {
            return Some(Value::Null);
        }
    }
    let mut address = Map::new();
    for name in ADDRESS {
        let part = given.get(name).filter(|part| !part.is_null());
        let part = part.map(|part| coerce::text(Some(part)).ok_or(()));
        address.insert(name.to_owned(), part.transpose().ok()?.into());
    }
    Some(address.into())
}

/// What a listing asks for.
#[derive(Debug)]
struct Asked {
    card: String,
    options: Vec<Value>,
    graded: Value,
    quantity: i64,
    code: Option<String>,
    address: Value,
}

impl Asked {
    /// In the order the route and the intent look at it.
    fn read(body: &Value) -> Result<Self, Stop> {
        let failed = || Stop::refused(FAILED);
        let given = |name: &str| body.get(name).filter(|given| !given.is_null());
        let card = coerce::text(given("catalogItemId")).ok_or_else(failed)?;
        let options = options(body.get("selectedOptions")).ok_or_else(failed)?;
        let graded = match given("gradedCard") {
            None => Value::Null,
            Some(card) => snapshot(card).ok_or(Stop::refused(NO_SNAPSHOT))?,
        };
        let zero = json!(0);
        let quantity = given("quantity").or(given("quantityCap")).unwrap_or(&zero);
        let quantity = coerce::number(quantity).ok_or_else(failed)?;
        let address = address(body.get("shipFromAddress")).ok_or_else(failed)?;

        new_items::ordered(&options)?;
        let quantity = whole(&json!(quantity)).ok_or(Stop::refused(NOT_WHOLE))?;
        if quantity < 1 {
            return Err(Stop::refused(NOT_VALID));
        }
        let code = body.get("shipFromCode").and_then(Value::as_str);
        Ok(Self {
            card,
            options,
            graded,
            quantity,
            code: new_items::optional(code).map(str::to_owned),
            address,
        })
    }

    /// `normalizeInventoryMutationIntent`
    fn intent(&self, account: &str) -> Result<Value, Stop> {
        let address = match &self.address {
            Value::Null => Value::Null,
            address => location_changes::address(address)?,
        };
        Ok(json!({
            "accountId": js::trim(account),
            "catalogItemId": js::trim(&self.card),
            "selectedOptions": new_items::ordered(&self.options)?,
            "gradedCard": new_items::intended(&self.graded),
            "quantity": self.quantity,
            "shipFromCode": self.code,
            "shipFromAddress": address,
        }))
    }
}

/// `POST /items/listing-stock/ensure`
pub async fn ensure(dbs: [&Pool; 2], call: Call) -> Result<Answer, Failed> {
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
            let done = make(&mut work, account, &asked).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    match done.await {
        Ok(told) => Ok(Answer::new(StatusCode::CREATED, told)),
        Err(stop) => stop.answer(),
    }
}

/// `createListingStockGradedCard`: a card that is given says more of the one the options name, and
/// nothing else.
fn graded(kind: Kind, given: &Value) -> Result<Value, Stop> {
    if kind == Kind::Raw && !given.is_null() {
        return Err(Stop::refused(ONLY_GRADED));
    }
    let chosen = new_items::graded(kind, Some(None))?;
    if chosen.is_null() || given.is_null() {
        return Ok(chosen);
    }
    let mut card = given.clone();
    for name in ["gradingCompany", "grade"] {
        if card[name].as_str().map(js::trim) != chosen[name].as_str() {
            return Err(Stop::refused(ANOTHER_GRADE));
        }
        card[name] = chosen[name].clone();
    }
    Ok(card)
}

/// A place as its row has it.
struct Shelf {
    id: String,
    name: String,
    code: String,
    address: Value,
}

impl Shelf {
    fn read(row: &Row) -> Result<Self, Stop> {
        Ok(Self {
            id: column(row, 0)?,
            name: column(row, 1)?,
            code: column(row, 2)?,
            address: column(row, 3)?,
        })
    }
}

/// The seller's place for such stock, and whether it was made just now.
async fn shelf(work: &mut Work<'_>, account: &str, asked: &Asked) -> Result<(Shelf, bool), Stop> {
    let rows = work.session().query(PLACES, &[text(&account)]).await?;
    for row in &rows {
        let shelf = Shelf::read(row)?;
        if shelf.name == NAME {
            return Ok((shelf, false));
        }
    }
    if asked.address.is_null() {
        return Err(Stop::refused(NO_ADDRESS));
    }
    let place = Place::read(&json!({
        "name": NAME,
        "description": DESCRIPTION,
        "shipFromCode": asked.code.as_deref().unwrap_or(CODE),
        "shipFromAddress": asked.address,
    }))?;
    let told = location_changes::add(work, account, &place, "/listing-location").await?;
    let id = told["storageLocationId"].as_str();
    let id = id.ok_or(Stop::refused(mutations::UNPROVED))?;
    let address = js::stringify(&asked.address);
    let binds = [text(&id), text(&address)];
    work.session().execute(ADDRESSED, &binds).await?;
    let rows = work
        .session()
        .query(PLACE, &[text(&id), text(&account)])
        .await?;
    let row = rows.first().ok_or(Stop::refused(NO_PLACE))?;
    Ok((Shelf::read(row)?, true))
}

/// `createListingStockInventoryItemId`
fn item_id(account: &str, card: &str, product: &Product, graded: &Value, shelf: &str) -> String {
    let input = json!({
        "accountId": account,
        "catalogItemId": card,
        "productId": product.id,
        "selectedOptions": product.selection,
        "gradedCard": graded,
        "storageLocationId": shelf,
    });
    format!(
        "inv_listing_stock_{}",
        &digest(&js::stringify(&input))[..24]
    )
}

async fn make(work: &mut Work<'_>, account: &str, asked: &Asked) -> Result<Value, Stop> {
    let step = Step {
        path: "",
        family: "listing-stock-ensure",
        target: "listing-stock",
        intent: asked.intent(account)?,
    };
    if let Some(told) = work.accept(&step).await? {
        return Ok(told);
    }
    let card = &asked.card;
    let (product, kind) = new_items::product(work, card, &asked.options, NOT_ACTIVE).await?;
    let evidence = graded(kind, &asked.graded)?;
    // As the item stores it, so that a later request finds the item by it.
    let graded = new_items::tidied(&evidence);
    let (shelf, is_new_shelf) = shelf(work, account, asked).await?;
    // Items used to be named after the evidence as it was sent.
    let ids = [&graded, &evidence].map(|of| item_id(account, card, &product, of, &shelf.id));

    let options = js::stringify(&product.selection.clone().into());
    let told = (!graded.is_null()).then(|| js::stringify(&graded));
    let of = [
        text(&account),
        (&ids.as_slice(), Type::TEXT_ARRAY),
        text(card),
        text(&product.id),
        text(&options),
        text(&told),
        text(&shelf.id),
    ];
    let listed = work.session().query(LISTED, &of).await?;
    let is_listed = !listed.is_empty();
    let id: String = match listed.first() {
        Some(row) => column(row, 0)?,
        None => ids[0].clone(),
    };
    let (mut total, mut free, mut added) = (asked.quantity, asked.quantity, 0);
    if is_listed {
        total = stock::item(work, account, &id).await?.item.total;
        let holds = stock::holds(work, account, &id, total).await?;
        free = total - holds.active.iter().map(|held| held.quantity).sum::<i64>();
        added = (asked.quantity - free).max(0);
        if added > 0 {
            adjustments::fill(work, account, &id, added).await?;
            (total, free) = (total + added, free + added);
        }
    } else {
        let acquired = Acquired::read(None)?;
        let of = [card, &shelf.id].map(String::as_str);
        let item = Item::untold(of, &product, &graded, asked.quantity, &acquired);
        begin(work, account, &id, &item).await?;
    }
    let result = json!({
        "inventoryItemId": id,
        "storageLocationId": shelf.id,
        "createdStorageLocation": is_new_shelf,
        "createdInventoryItem": !is_listed,
        "adjustedQuantityBy": added,
        "snapshot": {
            "inventoryItemId": id,
            "catalogItemId": card,
            "productId": product.id,
            "selectedOptions": product.selection,
            "gradedCard": graded,
            "storageLocationId": shelf.id,
            "storageLocationName": shelf.name,
            "shipFromCode": shelf.code,
            "shipFromAddress": shelf.address,
            "totalQuantity": total,
            "availableQuantity": free,
            "acquisitionCostAmount": null,
            "acquisitionCostCurrencyCode": null,
        },
    });
    work.complete(&step, &result).await?;
    Ok(result)
}

/// A new item, as a part of the change that puts it on sale.
async fn begin(work: &mut Work<'_>, account: &str, id: &str, item: &Item<'_>) -> Result<(), Stop> {
    let step = Step {
        path: "/listing-item",
        family: new_items::FAMILY,
        target: id,
        intent: item.intent(account, id)?,
    };
    if work.accept(&step).await?.is_some() {
        return Ok(());
    }
    // The stock list may be behind it.
    if !stock::history(work, &stock::stream(id)).await?.is_empty() {
        return Err(Stop::refused(IS_THERE));
    }
    let told = new_items::store(work, account, id, item).await?;
    work.complete(&step, &told).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn whole_address() -> Value {
        json!({
            "name": " Shop", "line1": "1 Main St", "city": "Austin", "state": "TX", "postalCode": 78701,
            "country": "us ", "phone": null,
        })
    }

    fn slab() -> Value {
        json!({ "gradingCompany": " PSA", "grade": "10", "conditionDescriptors": ["b", "a"] })
    }

    #[test]
    fn a_body_has_no_field_nobody_knows() {
        let is_accepted = |body: Value| is_accepted(body.as_object().unwrap());
        for body in [
            json!({}),
            json!({ "gradedCard": null, "shipFromAddress": null, "selectedOptions": "[]" }),
            json!({ "gradedCard": { "population": null }, "shipFromAddress": {} }),
            json!({ "gradedCard": { "population": { "asOf": 1 } } }),
        ] {
            assert!(is_accepted(body.clone()), "{body}");
        }
        for body in [
            json!({ "selectedOptions": null }),
            json!({ "gradedCard": false }),
            json!({ "gradedCard": { "company": "PSA" } }),
            json!({ "gradedCard": { "population": [] } }),
            json!({ "gradedCard": { "population": { "total": 1 } } }),
            json!({ "shipFromAddress": { "verification": null } }),
        ] {
            assert!(!is_accepted(body.clone()), "{body}");
        }
    }

    #[test]
    fn a_graded_card_is_whole_or_none_at_all() {
        let mut card = slab();
        let told = snapshot(&card).unwrap();
        assert_eq!(
            told.to_string(),
            concat!(
                r#"{"gradingCompany":" PSA","grade":"10","certificationNumber":null,"population":null,"#,
                r#""conditionDescriptors":["b","a"]}"#
            )
        );
        let population = |of: Value| {
            let mut card = slab();
            card["population"] = of;
            snapshot(&card).map(|card| card["population"].clone())
        };
        let counted = json!({ "populationAtGrade": 3.0, "populationHigher": null, "source": "x" });
        let told = json!({ "populationAtGrade": 3, "populationHigher": null, "source": "x", "asOf": null });
        assert_eq!(population(counted), Some(told));
        for of in [
            json!({ "populationAtGrade": 3 }),
            json!({ "populationAtGrade": -1, "populationHigher": 0 }),
            json!({ "populationAtGrade": 0.5, "populationHigher": 0 }),
            json!({ "populationAtGrade": "3", "populationHigher": 0 }),
            json!({ "populationAtGrade": 3, "populationHigher": 0, "asOf": 1 }),
        ] {
            assert_eq!(population(of.clone()), None, "{of}");
        }
        card["certificationNumber"] = 12.into();
        assert_eq!(snapshot(&card), None);
        assert_eq!(
            snapshot(&json!({ "gradingCompany": "PSA", "grade": "10" })),
            None
        );
        let mut card = slab();
        card["conditionDescriptors"] = json!([1]);
        assert_eq!(snapshot(&card), None);
    }

    #[test]
    fn a_card_that_is_given_names_the_grade_that_is_chosen() {
        let ten = || Kind::Graded {
            company: Some("PSA".into()),
            grade: Some("10".into()),
        };
        let refused = |message| Err(Stop::refused(message));
        let given = snapshot(&slab()).unwrap();
        assert_eq!(graded(Kind::Raw, &Value::Null), Ok(Value::Null));
        assert_eq!(graded(Kind::Raw, &given), refused(ONLY_GRADED));
        assert_eq!(
            graded(Kind::Unsupported, &given),
            refused(new_items::NO_DETAILS)
        );
        let chosen = graded(ten(), &Value::Null).unwrap();
        assert_eq!(chosen["conditionDescriptors"], json!([]));
        let more = graded(ten(), &given).unwrap();
        assert_eq!(
            (&more["gradingCompany"], &more["conditionDescriptors"]),
            (&json!("PSA"), &json!(["b", "a"]))
        );
        let mut other = given;
        other["grade"] = "9".into();
        assert_eq!(graded(ten(), &other), refused(ANOTHER_GRADE));
    }

    #[test]
    fn a_body_is_refused_for_its_first_fault() {
        let said = |body: &Value| match Asked::read(body) {
            Err(Stop::Refused(message)) => message,
            other => panic!("{body}: {other:?}"),
        };
        let odd = json!({ "toString": 1 });
        for (body, message) in [
            (json!({ "catalogItemId": odd, "gradedCard": {} }), FAILED),
            (json!({ "selectedOptions": [{ "optionId": odd }] }), FAILED),
            (json!({ "gradedCard": {}, "quantity": odd }), NO_SNAPSHOT),
            (json!({ "shipFromAddress": { "name": odd } }), FAILED),
            (
                json!({ "selectedOptions": [
                    { "dimensionId": 1, "optionId": "x" }, { "dimensionId": "1", "optionId": "y" },
                ] }),
                new_items::TWICE,
            ),
            (json!({ "quantity": "many" }), NOT_WHOLE),
            (json!({ "quantity": 0, "quantityCap": 2 }), NOT_VALID),
            (json!({}), NOT_VALID),
        ] {
            assert_eq!(said(&body), message, "{body}");
        }
    }

    #[test]
    fn an_address_is_kept_as_it_is_written_and_intended_in_one_way() {
        let asked = Asked::read(&json!({
            "catalogItemId": "cat_1 ", "quantityCap": "2", "shipFromCode": " ", "shipFromAddress": whole_address(),
            "selectedOptions": [{ "dimensionId": "a", "optionId": "x" }, { "dimensionId": "b", "optionId": null }],
        }));
        let asked = asked.unwrap();
        assert_eq!(
            asked.address.to_string(),
            concat!(
                r#"{"name":" Shop","company":null,"line1":"1 Main St","line2":null,"city":"Austin","#,
                r#""state":"TX","postalCode":"78701","country":"us ","phone":null,"email":null}"#
            )
        );
        let intent = asked.intent("acc_1").unwrap();
        assert_eq!(intent["shipFromAddress"]["name"], "Shop");
        assert_eq!(intent["shipFromAddress"]["country"], "US");
        assert_eq!(
            intent["selectedOptions"],
            json!([{ "dimensionId": "a", "optionId": "x" }])
        );
        assert_eq!(
            (&intent["quantity"], &intent["shipFromCode"]),
            (&json!(2), &Value::Null)
        );
        for name in NEEDED {
            let mut part = whole_address();
            part[name] = " ".into();
            assert_eq!(address(Some(&part)), Some(Value::Null), "{name}");
        }
        assert_eq!(address(None), Some(Value::Null));
    }

    /// The id is what `createListingStockInventoryItemId` makes of the same.
    #[test]
    fn an_item_is_named_by_what_it_is_and_where() {
        let product = Product {
            id: "cat_1::form:raw".into(),
            selection: vec![json!({ "dimensionId": "form", "optionId": "raw" })],
        };
        assert_eq!(
            item_id("acc_1", "cat_1", &product, &Value::Null, "loc_1"),
            "inv_listing_stock_ea06122561b8d958ee9e321d"
        );
    }
}
