//! What a lot cost: `receipt-cost.ts`. A total is split over the units of the lot to the cent.

use chase_sets_api_mounts::money;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// `Number.MAX_SAFE_INTEGER`
const SAFE: f64 = 9_007_199_254_740_991.0;

#[derive(Clone, Debug, PartialEq)]
pub enum Cost {
    Unknown,
    Unit {
        currency: String,
        cents: i64,
    },
    Total {
        is_actual: bool,
        currency: String,
        cents: i64,
    },
    MarketRate {
        cents: i64,
        rate_bps: i64,
        deduction_cents: i64,
    },
}

/// A whole number from 0 to `most`.
fn whole(given: Option<&Value>, usual: i64, most: f64) -> Option<i64> {
    let Some(given) = given else {
        return Some(usual);
    };
    let number = given.as_f64()?;
    (number.fract() == 0.0 && (0.0..=most).contains(&number)).then_some(number as i64)
}

/// `trySignedMoneyToCents`
fn signed(given: Option<&Value>) -> Option<i64> {
    money::cents(js::trim(given?.as_str()?))
}

/// `tryMoneyToCents`, which takes no sign at all.
fn unsigned(given: Option<&Value>) -> Option<i64> {
    let text = js::trim(given?.as_str()?);
    signed(given).filter(|_| !text.starts_with('-'))
}

impl Cost {
    /// `parseReceiptCost`. None for what is no cost.
    pub fn read(given: &Value) -> Option<Self> {
        let fields = given.as_object()?;
        let only = |names: &[&str]| fields.keys().all(|name| names.contains(&name.as_str()));
        let kind = fields.get("kind")?.as_str()?;
        if kind == "unknown" {
            return only(&["kind"]).then_some(Self::Unknown);
        }
        if kind == "market-rate-v2" {
            let cost = Self::MarketRate {
                cents: unsigned(fields.get("marketUnitAmount"))?,
                rate_bps: whole(fields.get("rateBps"), 7500, 10_000.0)?,
                deduction_cents: whole(fields.get("deductionCents"), 30, SAFE)?,
            };
            let known = ["kind", "marketUnitAmount", "rateBps", "deductionCents"];
            return only(&known).then_some(cost);
        }
        let currency = currency(fields)?;
        let is_actual = kind == "actual";
        if is_actual && fields.contains_key("unitAmount") {
            let cents = unsigned(fields.get("unitAmount"))?;
            let known = ["kind", "currencyCode", "unitAmount"];
            return only(&known).then_some(Self::Unit { currency, cents });
        }
        let cents = signed(fields.get("totalAmount"))?;
        let is_known = is_actual || kind == "estimated";
        (is_known && only(&["kind", "currencyCode", "totalAmount"])).then_some(Self::Total {
            is_actual,
            currency,
            cents,
        })
    }

    /// What it says, in the one way an intent writes it.
    pub fn intent(&self) -> Value {
        match self {
            Self::Unknown => json!({ "kind": "unknown" }),
            Self::Unit { currency, cents } => json!({
                "kind": "actual", "currencyCode": currency, "unitAmount": money::amount(*cents),
            }),
            Self::Total {
                currency, cents, ..
            } => json!({
                "kind": self.status(), "currencyCode": currency, "totalAmount": money::amount(*cents),
            }),
            Self::MarketRate { .. } => self.estimate("kind"),
        }
    }

    fn status(&self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Unit { .. }
            | Self::Total {
                is_actual: true, ..
            } => "actual",
            Self::Total { .. } | Self::MarketRate { .. } => "estimated",
        }
    }

    /// The rate and what it is a rate of. An intent and a fact name what kind it is differently.
    fn estimate(&self, name: &str) -> Value {
        let Self::MarketRate {
            cents,
            rate_bps,
            deduction_cents,
        } = self
        else {
            return Value::Null;
        };
        json!({
            name: "market-rate-v2",
            "marketUnitAmount": money::amount(*cents),
            "rateBps": rate_bps,
            "deductionCents": deduction_cents,
        })
    }

    /// `receiptFact` of a lot of `quantity` units, of which there is at least one.
    pub fn fact(&self, quantity: i64) -> Value {
        let units = i128::from(quantity);
        let (currency, total) = match self {
            Self::Unknown => {
                return json!({
                    "quantity": quantity, "status": "unknown", "currencyCode": null, "totalCents": null,
                    "allocation": [],
                });
            }
            Self::Unit { currency, cents } => (currency.as_str(), i128::from(*cents) * units),
            Self::Total {
                currency, cents, ..
            } => (currency.as_str(), i128::from(*cents)),
            Self::MarketRate {
                cents,
                rate_bps,
                deduction_cents,
            } => {
                // To the nearest cent.
                let rate = (i128::from(*cents) * i128::from(*rate_bps) + 5_000) / 10_000;
                ("USD", (rate - i128::from(*deduction_cents)) * units)
            }
        };
        let mut fact = json!({
            "quantity": quantity,
            "status": self.status(),
            "currencyCode": currency,
            "totalCents": total.to_string(),
            "allocation": allocated(total, quantity),
        });
        if matches!(self, Self::MarketRate { .. }) {
            fact["estimate"] = self.estimate("preset");
        }
        fact
    }
}

fn currency(fields: &Map<String, Value>) -> Option<String> {
    let code = fields.get("currencyCode")?.as_str()?;
    let is_code = code.len() == 3 && code.bytes().all(|letter| letter.is_ascii_uppercase());
    is_code.then(|| code.to_owned())
}

/// `allocate`: the units that cost one cent more than the others come first.
fn allocated(total: i128, quantity: i64) -> Vec<Value> {
    let (each, left) = (total / i128::from(quantity), total % i128::from(quantity));
    // Fewer than the units there are.
    let dearer = left.abs() as i64;
    let run =
        |units: i64, cents: i128| json!({ "quantity": units, "unitCents": cents.to_string() });
    let mut runs = Vec::new();
    if dearer > 0 {
        runs.push(run(dearer, each + left.signum()));
    }
    runs.push(run(quantity - dearer, each));
    runs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cost_is_split_over_its_units_to_the_cent() {
        let unit = json!({ "kind": "actual", "currencyCode": "USD", "unitAmount": " 1.5 " });
        let total = |kind: &str, amount: &str| json!({ "kind": kind, "currencyCode": "EUR", "totalAmount": amount });
        let rate = json!({ "kind": "market-rate-v2", "marketUnitAmount": "1.01" });
        let mut low = rate.clone();
        (low["rateBps"], low["deductionCents"]) = (0.into(), 7.into());
        for (cost, quantity, told) in [
            (
                json!({ "kind": "unknown" }),
                3,
                r#"{"quantity":3,"status":"unknown","currencyCode":null,"totalCents":null,"allocation":[]}"#,
            ),
            (
                unit,
                2,
                r#"{"quantity":2,"status":"actual","currencyCode":"USD","totalCents":"300","allocation":[{"quantity":2,"unitCents":"150"}]}"#,
            ),
            (
                total("estimated", "10"),
                3,
                r#"{"quantity":3,"status":"estimated","currencyCode":"EUR","totalCents":"1000","allocation":[{"quantity":1,"unitCents":"334"},{"quantity":2,"unitCents":"333"}]}"#,
            ),
            (
                total("actual", "-0.05"),
                3,
                r#"{"quantity":3,"status":"actual","currencyCode":"EUR","totalCents":"-5","allocation":[{"quantity":2,"unitCents":"-2"},{"quantity":1,"unitCents":"-1"}]}"#,
            ),
            (
                rate,
                2,
                r#"{"quantity":2,"status":"estimated","currencyCode":"USD","totalCents":"92","allocation":[{"quantity":2,"unitCents":"46"}],"estimate":{"preset":"market-rate-v2","marketUnitAmount":"1.01","rateBps":7500,"deductionCents":30}}"#,
            ),
            (
                low,
                1,
                r#"{"quantity":1,"status":"estimated","currencyCode":"USD","totalCents":"-7","allocation":[{"quantity":1,"unitCents":"-7"}],"estimate":{"preset":"market-rate-v2","marketUnitAmount":"1.01","rateBps":0,"deductionCents":7}}"#,
            ),
        ] {
            let fact = Cost::read(&cost).unwrap().fact(quantity);
            assert_eq!(js::stringify(&fact), told);
        }
    }

    #[test]
    fn a_cost_of_many_dear_units_loses_nothing() {
        let cost =
            json!({ "kind": "actual", "currencyCode": "USD", "unitAmount": "9999999999.99" });
        let told = Cost::read(&cost).unwrap().fact(2_147_483_647);
        assert_eq!(told["totalCents"], "2147483646997852516353");
    }

    #[test]
    fn an_intent_says_a_cost_in_one_way() {
        for (cost, told) in [
            (json!({ "kind": "unknown" }), json!({ "kind": "unknown" })),
            (
                json!({ "unitAmount": "007.5", "currencyCode": "USD", "kind": "actual" }),
                json!({ "kind": "actual", "currencyCode": "USD", "unitAmount": "7.50" }),
            ),
            (
                json!({ "kind": "estimated", "currencyCode": "USD", "totalAmount": "-0" }),
                json!({ "kind": "estimated", "currencyCode": "USD", "totalAmount": "0.00" }),
            ),
            (
                json!({ "kind": "market-rate-v2", "marketUnitAmount": "2", "rateBps": 1.0 }),
                json!({ "kind": "market-rate-v2", "marketUnitAmount": "2.00", "rateBps": 1, "deductionCents": 30 }),
            ),
        ] {
            assert_eq!(Cost::read(&cost).unwrap().intent(), told);
        }
    }

    #[test]
    fn what_is_no_cost_is_refused() {
        let usd = |kind: &str, more: Value| {
            let mut cost = json!({ "kind": kind, "currencyCode": "USD" });
            let fields = cost.as_object_mut().unwrap();
            fields.extend(more.as_object().unwrap().clone());
            cost
        };
        let rate = |more: Value| {
            let mut cost = json!({ "kind": "market-rate-v2", "marketUnitAmount": "1" });
            let fields = cost.as_object_mut().unwrap();
            fields.extend(more.as_object().unwrap().clone());
            cost
        };
        for cost in [
            json!(null),
            json!([]),
            json!("unknown"),
            json!({}),
            json!({ "kind": "unknown", "totalAmount": "1" }),
            usd("free", json!({ "totalAmount": "1" })),
            usd(
                "actual",
                json!({ "currencyCode": "usd", "unitAmount": "1" }),
            ),
            usd(
                "actual",
                json!({ "currencyCode": "USD\n", "unitAmount": "1" }),
            ),
            usd("actual", json!({ "unitAmount": 1 })),
            usd("actual", json!({ "unitAmount": "-0" })),
            usd("actual", json!({ "unitAmount": null, "totalAmount": "1" })),
            usd("actual", json!({ "unitAmount": "1", "totalAmount": "1" })),
            usd("actual", json!({ "totalAmount": "1.001" })),
            usd("actual", json!({ "totalAmount": "10000000000" })),
            usd("estimated", json!({ "unitAmount": "1" })),
            rate(json!({ "marketUnitAmount": null })),
            rate(json!({ "marketUnitAmount": "-1" })),
            rate(json!({ "rateBps": 10_001 })),
            rate(json!({ "rateBps": null })),
            rate(json!({ "deductionCents": -1 })),
            rate(json!({ "deductionCents": 0.5 })),
            rate(json!({ "currencyCode": "USD" })),
        ] {
            assert_eq!(Cost::read(&cost), None, "{cost}");
        }
    }
}
