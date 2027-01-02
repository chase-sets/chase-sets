//! Whether a Live export already shows what a change asks for.
use serde_json::Value;

/// One listing as an export has it.
pub struct Live {
    pub quantity: i32,
    /// What is staged on TCGplayer and not on sale yet.
    pub delta: i32,
    pub minor: Option<i64>,
    pub currency: String,
}

/// `showsChange`: whether Live is exactly what the change asked for, with nothing
/// still waiting on it. None is a change that names no quantity and price.
pub fn shows(change: &Value, live: &Live) -> Option<bool> {
    if live.delta != 0 {
        return Some(false);
    }
    if change["kind"] == "delist" {
        return Some(live.quantity == 0);
    }
    let draft = change.get("draft")?;
    let price = draft.get("price")?;
    let [quantity, minor] = [draft.get("quantity")?, price.get("amountMinor")?].map(Value::as_f64);
    Some(
        quantity? == f64::from(live.quantity)
            && price.get("currency")? == live.currency.as_str()
            && live.minor.is_some_and(|live| Some(live as f64) == minor),
    )
}
