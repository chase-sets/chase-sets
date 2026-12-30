//! What Marketplace writes of an item it is asked to list, and the row it lists it
//! from: `upsertBatchInventorySnapshot` and `getInventoryItemSupply`.
use crate::{Message, Refused, message};
use chase_sets_projection_runner::js;
use serde_json::Value;

/// Inventory's answer for one item, with the version of the item's stream it was
/// read at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Recorded {
    pub catalog_item: String,
    pub product: String,
    pub location: String,
    /// The card it was recorded with, null for one without.
    pub card: Value,
    pub quantity: i64,
    /// An amount and its currency, which an older record may not have.
    pub cost: (Option<String>, Option<String>),
    pub version: i64,
}

impl Recorded {
    pub fn read(answer: &Value) -> Result<Self, Refused> {
        let text = |name: &str| answer[name].as_str().map(str::to_owned);
        let read = || {
            Some(Self {
                catalog_item: text("catalogItemId")?,
                product: text("productId")?,
                location: text("storageLocationId")?,
                card: answer["gradedCard"].clone(),
                quantity: answer["totalQuantity"].as_i64()?,
                cost: cost(
                    &answer["acquisitionCostAmount"],
                    &answer["acquisitionCostCurrencyCode"],
                )?,
                version: answer["streamVersion"].as_i64()?,
            })
        };
        read().ok_or(Refused::Failed)
    }
}

/// `parseAcquisitionCostSnapshot`. `None` for a cost the incumbent refuses.
fn cost(amount: &Value, currency: &Value) -> Option<(Option<String>, Option<String>)> {
    let amount = match amount {
        Value::Null => None,
        given => Some(money(given.as_str()?)?),
    };
    let currency = match currency {
        Value::Null => None,
        given => {
            let code = given.as_str()?;
            let capitals = code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase());
            Some((capitals && amount.is_some()).then(|| code.to_owned())?)
        }
    };
    Some((amount, currency))
}

/// `normalizeMoneyAmount`: whole units and up to two decimals, at most
/// 9999999999.99.
fn money(text: &str) -> Option<String> {
    let text = js::trim(text);
    let (whole, cents) = match text.split_once('.') {
        Some((whole, cents)) if matches!(cents.len(), 1 | 2) => (whole, cents),
        Some(_) => return None,
        None => (text, ""),
    };
    let digits = |part: &str| part.bytes().all(|byte| byte.is_ascii_digit());
    if whole.is_empty() || !digits(whole) || !digits(cents) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    (whole.len() <= 10).then(|| format!("{whole:0>1}.{cents:0<2}"))
}

/// The item's row and its location, as Marketplace has them once it has written
/// what it was told. A row that was as new already is not the message's.
#[derive(Clone, Debug)]
pub struct Row {
    pub catalog_item: String,
    pub product: String,
    /// In the row's order.
    pub options: Vec<(String, String)>,
    pub card: Value,
    pub location_name: String,
    pub ship_from_code: String,
    pub ship_from_address: Value,
}

impl Row {
    /// The options as a draft has them.
    pub fn selected(&self) -> Value {
        let option = |(dimension, option): &(String, String)| {
            serde_json::json!({
                "dimensionId": js::trim(dimension),
                "optionId": js::trim(option),
            })
        };
        self.options.iter().map(option).collect()
    }

    /// Whether a draft of the row is the one its message asks for, but for its
    /// card. The incumbent finds this by reading its own draft back.
    pub fn is_of(&self, message: &Message) -> bool {
        let snapshot = &message.snapshot;
        let options = match self.selected() {
            Value::Array(options) => message::in_order(options),
            _ => None,
        };
        let address = |given: &Value| js::identity(&message::normalized(given));
        js::trim(&self.catalog_item) == snapshot.catalog_item_id
            && self.product == snapshot.product_id
            && options
                .is_some_and(|options| js::identity(&options) == js::identity(message.options()))
            && js::trim(&self.location_name) == snapshot.storage_location_name
            && js::trim(&self.ship_from_code) == snapshot.ship_from_code
            && address(&self.ship_from_address) == address(&snapshot.ship_from_address)
    }
}

/// The options of a stored row, none for anything but a list. `None` for one the
/// incumbent cannot read.
pub fn options(stored: &Value) -> Option<Vec<(String, String)>> {
    let text = |option: &Value, name: &str| option[name].as_str().map(str::to_owned);
    let Some(options) = stored.as_array() else {
        return Some(Vec::new());
    };
    let pair = |option| Some((text(option, "dimensionId")?, text(option, "optionId")?));
    options.iter().map(pair).collect()
}
