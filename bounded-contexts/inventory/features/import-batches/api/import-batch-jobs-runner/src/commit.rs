//! What committing a row does to its seller's stock, and what Marketplace is told
//! of it (`commitSingleRow` of api/runtime.ts, the item commands of
//! inventory-items/domain, and what the receipts of both name).
use crate::{
    input::Terms,
    selection::{Grade, Product},
    snapshot::Mode,
    validation::acquired,
};
use chase_sets_inventory_draft_listing_message::{Authority, Message, VERSION, in_order};
use chase_sets_inventory_order_reservation_runner::stock;
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};

/// `connectorShadowCommitRefusal`: of a file that only shows how a connector's listings match.
pub const EVIDENCE: &str = "This import was checked automatically from your TCGplayer listings to show how they match the Catalog. It is never applied.";

/// A row that may not be committed as it is. Its seller reads the same of every
/// reason there is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

impl Terms {
    /// Whether the row asks for a draft listing of its stock.
    pub fn offers(&self) -> bool {
        let said = |text: &Option<String>| text.as_ref().is_some_and(|text| !text.is_empty());
        said(&self.price) && said(&self.price_currency) && self.cap.is_some_and(|cap| cap != 0)
    }
}

/// Stock that came in: how many, what each cost, and when the seller got them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Received {
    quantity: i64,
    /// In cents of a currency.
    cost: Option<(u64, String)>,
    /// As the row says it, and as a receipt compares it.
    at: Option<(String, String)>,
}

impl Received {
    /// `now` is when the row is committed, in milliseconds. A row that was checked
    /// before a date like its own was refused still stocks, without the date.
    pub fn of(terms: &Terms, quantity: i64, now: i64) -> Result<Self, Refused> {
        let cost = match (&terms.cost, &terms.cost_currency) {
            (None, None) => None,
            (Some(amount), Some(currency)) if currency_code(currency) => {
                Some((cents(amount).ok_or(Refused)?, currency.clone()))
            }
            _ => return Err(Refused),
        };
        let at = terms.acquired_at.as_ref();
        let at = at.filter(|at| !at.is_empty() && acquired(at, now).is_ok());
        let at = at.map(|at| Ok((at.clone(), canonical(at)?))).transpose()?;
        Ok(Self { quantity, cost, at })
    }

    /// `receiptFact`.
    fn receipt(&self) -> Value {
        let quantity = self.quantity;
        let Some((cents, currency)) = &self.cost else {
            return json!({
                "quantity": quantity,
                "status": "unknown",
                "currencyCode": null,
                "totalCents": null,
                "allocation": [],
            });
        };
        let total = i128::from(*cents) * i128::from(quantity);
        json!({
            "quantity": quantity,
            "status": "actual",
            "currencyCode": currency,
            "totalCents": total.to_string(),
            "allocation": [{ "quantity": quantity, "unitCents": cents.to_string() }],
        })
    }

    /// The acquisition occurrence of an event, and that of its receipt's intent.
    fn occurrences(&self) -> [Value; 2] {
        let Some((said, canonical)) = &self.at else {
            return [json!({ "kind": "unknown" }), json!({ "kind": "unknown" })];
        };
        [said, canonical]
            .map(|at| json!({ "kind": "occurred", "occurredAt": at, "source": "import-supplied" }))
    }
}

/// An item that a row makes of its stock.
#[derive(Debug, Clone, Copy)]
pub struct NewItem<'a> {
    pub id: &'a str,
    pub account: &'a str,
    pub catalog_item: &'a str,
    pub location: &'a str,
    pub received: &'a Received,
    /// Its certificate number, of a graded card whose row names it.
    pub number: Option<&'a str>,
}

impl NewItem<'_> {
    /// What the receipt of its creation names, where the options are the row's own.
    pub fn intent(&self, options: &Value) -> Result<Value, Refused> {
        let Received { quantity, cost, .. } = self.received;
        let [_, occurrence] = self.received.occurrences();
        let mut intent = json!({
            "accountId": js::trim(self.account),
            "catalogItemId": js::trim(self.catalog_item),
            "selectedOptions": intended(options).ok_or(Refused)?,
            "gradedCard": null,
            "storageLocationId": js::trim(self.location),
            "totalQuantity": quantity,
            "acquisitionCostAmount": cost.as_ref().map(|(cents, _)| money(*cents)),
            "acquisitionCostCurrencyCode": cost.as_ref().map(|(_, currency)| currency),
            "acquisitionOccurrence": occurrence,
            "itemIdOverride": self.id,
        });
        if let Some(number) = self.number {
            intent["certificationNumber"] = number.into();
        }
        Ok(intent)
    }

    /// `inventory.item.created`.
    pub fn created(&self, product: &Product, grade: Option<&Grade>) -> Value {
        let Received { quantity, cost, .. } = self.received;
        let [occurrence, _] = self.received.occurrences();
        let options = product.choices.iter().map(|choice| {
            json!({
                "dimensionId": js::trim(&choice.dimension),
                "optionId": js::trim(&choice.option),
            })
        });
        let grade = grade.map(|of| {
            json!({
                "gradingCompany": of.company,
                "grade": of.grade,
                "certificationNumber": self.number,
                "population": null,
                "conditionDescriptors": [],
            })
        });
        json!({
            "itemId": self.id,
            "accountId": self.account,
            "catalogItemId": js::trim(self.catalog_item),
            "productId": product.id,
            "selectedOptions": options.collect::<Value>(),
            "gradedCard": grade,
            "storageLocationId": js::trim(self.location),
            "totalQuantity": quantity,
            "acquisitionCostAmount": cost.as_ref().map(|(cents, _)| money(*cents)),
            "acquisitionCostCurrencyCode": cost.as_ref().map(|(_, currency)| currency),
            "acquisitionOccurrence": occurrence,
            "receipt": self.received.receipt(),
        })
    }
}

/// A change that a row makes to the stock of an item.
#[derive(Debug, Clone, Copy)]
pub struct Adjustment<'a> {
    pub item: &'a str,
    pub account: &'a str,
    pub mode: Mode,
    pub delta: i64,
    /// None for stock that is taken away.
    pub received: Option<&'a Received>,
}

impl Adjustment<'_> {
    /// What its event and its receipt's intent both say.
    fn told(&self) -> Map<String, Value> {
        let reason = match self.mode {
            Mode::Add => "Import quantity adjustment",
            Mode::Replace => "Import exact quantity",
        };
        let intake = self.mode == Mode::Add && self.delta > 0;
        let code = if intake { "intake" } else { "correction" };
        [
            ("quantityDelta", json!(self.delta)),
            ("reason", json!(reason)),
            ("reasonCode", json!(code)),
            ("sourceRef", Value::Null),
        ]
        .map(|(name, value)| (name.to_owned(), value))
        .into_iter()
        .collect()
    }

    /// What its receipt names.
    pub fn intent(&self) -> Value {
        let mut told = self.told();
        told.insert("operation".into(), json!("adjustment"));
        told.insert("accountId".into(), json!(js::trim(self.account)));
        told.insert("itemId".into(), json!(js::trim(self.item)));
        if let Some(received) = self.received {
            let [_, occurrence] = received.occurrences();
            told.insert("acquisitionOccurrence".into(), occurrence);
            if let Some((cents, currency)) = &received.cost {
                let cost = json!({
                    "kind": "actual",
                    "currencyCode": currency,
                    "unitAmount": money(*cents),
                });
                told.insert("receiptCost".into(), cost);
            }
        }
        Value::Object(told)
    }

    /// `inventory.item.adjusted`.
    pub fn adjusted(&self) -> Value {
        let mut told = self.told();
        told.insert("itemId".into(), json!(self.item));
        if let Some(received) = self.received {
            let [occurrence, _] = received.occurrences();
            told.insert("acquisitionOccurrence".into(), occurrence);
            told.insert("receipt".into(), received.receipt());
        }
        Value::Object(told)
    }
}

/// The company and number of a card that only one item in stock may have. Text such as
/// "N/A" or "000" names no card.
pub fn certificate(graded: &Value) -> Result<Option<(&str, &str)>, Refused> {
    let number = match &graded["certificationNumber"] {
        Value::Null => return Ok(None),
        number => number.as_str().ok_or(Refused)?,
    };
    if !number.bytes().any(|byte| matches!(byte, b'1'..=b'9')) {
        return Ok(None);
    }
    let company = graded["gradingCompany"].as_str().ok_or(Refused)?;
    Ok(Some((company, number)))
}

/// Where a row's stock ships from, as its storage location has it now.
#[derive(Debug, Clone, PartialEq)]
pub struct Origin {
    pub name: String,
    pub code: String,
    pub address: Value,
}

/// The draft listing of a row's stock.
#[derive(Debug, Clone, Copy)]
pub struct Draft<'a> {
    pub batch: &'a str,
    pub row: &'a str,
    pub item: &'a str,
    pub quantity: i64,
    pub committed_at: &'a str,
    pub origin: &'a Origin,
}

impl Draft<'_> {
    /// The message that asks Marketplace for it, or a refusal where the contract
    /// has no such message.
    pub fn message(&self, terms: &Terms, authority: &Authority) -> Result<Message, Refused> {
        let message = json!({
            "schemaVersion": VERSION,
            "messageId": self.row,
            "authority": {
                "tenantId": authority.tenant_id,
                "accountId": authority.account_id,
                "performedByUserId": authority.performed_by_user_id,
            },
            "snapshot": {
                "importBatchId": self.batch,
                "importRowId": self.row,
                "committedAt": self.committed_at,
                "inventoryItemId": self.item,
                "catalogItemId": terms.item,
                "productId": terms.product,
                "selectedOptions": terms.options,
                "storageLocationId": terms.location,
                "storageLocationName": self.origin.name,
                "shipFromCode": self.origin.code,
                "shipFromAddress": self.origin.address,
                "totalQuantity": self.quantity,
                "acquisitionCostAmount": terms.cost,
                "priceAmount": terms.price,
                "priceCurrencyCode": terms.price_currency,
                "quantityCap": terms.cap.map(|cap| cap.min(self.quantity)),
            },
        });
        Message::read(&message, authority).ok_or(Refused)
    }
}

/// The id of what a row makes: `itemIdForRow` and `listingIdForRow`.
pub fn made(row: &str, kind: &str) -> String {
    row.strip_prefix("imr_")
        .map_or_else(|| row.to_owned(), |row| format!("{kind}_{row}"))
}

/// `options` of mutation-intent.ts: trimmed, and in their dimensions' order.
fn intended(options: &Value) -> Option<Value> {
    let option = |option: &Value| {
        let option = option.as_object().filter(|option| option.len() == 2)?;
        let text = |key: &str| Some(js::trim(option.get(key)?.as_str()?));
        let (dimension, option) = (text("dimensionId")?, text("optionId")?);
        Some(json!({ "dimensionId": dimension, "optionId": option }))
    };
    in_order(
        options
            .as_array()?
            .iter()
            .map(option)
            .collect::<Option<_>>()?,
    )
}

/// `instant` of mutation-intent.ts: the same time in UTC, to the last digit of its
/// fraction that says anything.
fn canonical(text: &str) -> Result<String, Refused> {
    let (second, rest) = text.split_at_checked(19).ok_or(Refused)?;
    let zone = rest.trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    let fraction = rest[..rest.len() - zone.len()].trim_end_matches('0');
    let fraction = Some(fraction).filter(|fraction| *fraction != ".");
    let whole = stock::instant(&json!(format!("{second}{zone}"))).map_err(|_| Refused)?;
    let whole = time::iso(whole).ok_or(Refused)?;
    let whole = whole.get(..19).ok_or(Refused)?;
    Ok(format!("{whole}{}Z", fraction.unwrap_or_default()))
}

fn currency_code(text: &str) -> bool {
    text.len() == 3 && text.bytes().all(|byte| byte.is_ascii_uppercase())
}

/// `tryMoneyToCents`.
fn cents(amount: &str) -> Option<u64> {
    let amount = js::trim(amount);
    let (whole, part) = amount.split_once('.').unwrap_or((amount, "0"));
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(whole) || !digits(part) || part.len() > 2 {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    // MONEY_AMOUNT_MAX is ten nines before its point.
    let known = whole.len() <= 10;
    known.then(|| format!("{whole}{part:0<2}").parse().ok())?
}

fn money(cents: u64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}
