//! `resolvePolicy(shippingRatesPolicy)` and the quote it prices, over the
//! policy document in force, read fresh in the fact's transaction.
use crate::{Stop, money::Cents};
use serde_json::{Value, json};

pub const POLICY_KEY: &str = "ordering.shipping-rates";

/// The first of `listActivePolicyDocuments`' candidates in force now.
pub const ACTIVE_SQL: &str = "SELECT value FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND effective_from <= clock_timestamp()
       AND (effective_until IS NULL OR effective_until > clock_timestamp())
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC
     LIMIT 1";

const AMOUNTS: [&str; 5] = [
    "letterAmount",
    "standardParcelAmount",
    "expeditedParcelAmount",
    "priorityParcelAmount",
    "parcelAdditionalOunceAmount",
];
const OUNCES: &str = "parcelIncludedOunces";

/// The six rates as the order records them, and as a shipment is priced by them.
#[derive(Clone, Debug, PartialEq)]
pub struct Rates {
    pub snapshot: Value,
    letter: Cents,
    standard: Cents,
    expedited: Cents,
    priority: Cents,
    ounce: Cents,
    included: f64,
}

impl Rates {
    /// `decodeShippingRates` of the document in force, or the launch rates
    /// with none.
    pub fn stored(document: Option<Value>) -> Result<Self, Stop> {
        let snapshot = document.unwrap_or_else(|| {
            json!({
                "letterAmount": "1.49",
                "standardParcelAmount": "4.99",
                "expeditedParcelAmount": "7.49",
                "priorityParcelAmount": "9.99",
                "parcelIncludedOunces": 4,
                "parcelAdditionalOunceAmount": "0.32",
            })
        });
        let rates = snapshot.as_object().ok_or(Stop::Poison)?;
        // With each of the six read below, a seventh is one too many.
        if rates.len() != AMOUNTS.len() + 1 {
            return Err(Stop::Poison);
        }
        let mut amounts = [Cents::default(); AMOUNTS.len()];
        for (amount, name) in amounts.iter_mut().zip(AMOUNTS) {
            let stored = rates.get(name);
            *amount = Cents::parse(stored)?;
            let canonical = stored.and_then(Value::as_str) == Some(&amount.to_string());
            if !canonical || *amount > Cents::new(10_000)? {
                return Err(Stop::Poison);
            }
        }
        let included = rates
            .get(OUNCES)
            .and_then(Value::as_f64)
            .filter(|ounces| ounces.fract() == 0.0 && (0.0..=1000.0).contains(ounces))
            .ok_or(Stop::Poison)?;
        let [letter, standard, expedited, priority, ounce] = amounts;
        Ok(Self {
            letter,
            standard,
            expedited,
            priority,
            ounce,
            included,
            snapshot,
        })
    }

    /// `defaultShippingQuotePolicy`'s base amount for a package plan.
    pub fn quote(&self, option: &str, plan: &Value) -> Result<Cents, Stop> {
        let parcel = match option {
            "priority" => self.priority,
            "expedited" => self.expedited,
            _ => self.standard,
        };
        let packages = plan["packages"].as_array().ok_or(Stop::Shape)?;
        Cents::sum(
            packages
                .iter()
                .map(|package| {
                    if package["mailpieceClass"] == "letter" {
                        return Ok(self.letter);
                    }
                    let ounces = package["billableWeightOunces"]
                        .as_f64()
                        .ok_or(Stop::Shape)?;
                    // Whole and never negative. One too large to convert is over
                    // the limit on money too, unless an extra ounce is free.
                    let extra = (ounces - self.included).max(0.0);
                    parcel.plus(self.ounce.times(extra as i64)?)
                })
                .collect::<Result<Vec<_>, _>>()?,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document() -> Value {
        json!({
            "letterAmount": "2.00", "standardParcelAmount": "6.00",
            "expeditedParcelAmount": "7.00", "priorityParcelAmount": "100.00",
            "parcelIncludedOunces": 10, "parcelAdditionalOunceAmount": "0.50",
        })
    }

    #[test]
    fn a_package_is_priced_by_the_rates_in_force() {
        let parcel = |ounces: f64| {
            json!({"packages": [
            {"mailpieceClass": "parcel", "billableWeightOunces": ounces}]})
        };
        let letter = json!({"packages": [{"mailpieceClass": "letter"}]});
        let launch = Rates::stored(None).unwrap();
        let stored = Rates::stored(Some(document())).unwrap();
        for (rates, option, plan, amount) in [
            (&launch, "standard", &letter, "1.49"),
            (&launch, "standard", &parcel(4.0), "4.99"),
            (&launch, "standard", &parcel(7.0), "5.95"),
            (&launch, "expedited", &parcel(7.0), "8.45"),
            (&launch, "priority", &parcel(4.0), "9.99"),
            (&stored, "priority", &letter, "2.00"),
            (&stored, "standard", &parcel(1.0), "6.00"),
            (&stored, "standard", &parcel(12.0), "7.00"),
            (&stored, "expedited", &parcel(12.0), "8.00"),
        ] {
            let quoted = rates.quote(option, plan).unwrap();
            assert_eq!(quoted.to_string(), amount, "{option}");
        }
        assert_eq!(launch.quote("standard", &parcel(1e30)), Err(Stop::Poison));
        assert_eq!(stored.snapshot, document());
    }

    #[test]
    fn a_document_that_is_not_the_six_rates_is_refused() {
        let edits: [(&str, Value); 9] = [
            ("extra", json!(1)),
            ("letterAmount", json!("2")),
            ("letterAmount", json!("02.00")),
            ("letterAmount", json!(2)),
            ("letterAmount", json!("100.01")),
            ("parcelIncludedOunces", json!("4")),
            ("parcelIncludedOunces", json!(4.5)),
            ("parcelIncludedOunces", json!(1001)),
            ("parcelIncludedOunces", json!(-1)),
        ];
        for (name, value) in edits {
            let mut document = document();
            document[name] = value.clone();
            assert_eq!(
                Rates::stored(Some(document)),
                Err(Stop::Poison),
                "{name} {value}"
            );
        }
        let mut short = document();
        short.as_object_mut().unwrap().remove("letterAmount");
        short["other"] = json!("1.00");
        for value in [short, json!(null), json!([])] {
            assert_eq!(Rates::stored(Some(value)), Err(Stop::Poison));
        }
    }
}
