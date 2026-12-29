use chase_sets_pricing_economics_override_runner::FACT_NAMES;
use serde_json::{Value, json};

/// `EconomicsResolution`.
#[derive(Clone, Debug)]
pub struct Resolution {
    pub(crate) resolved: bool,
    /// `Economics`, or `UnavailableEconomics` without its kind.
    pub(crate) answer: Value,
}

impl Resolution {
    pub fn revision(&self) -> &str {
        self.answer["revision"].as_str().unwrap_or_default()
    }

    /// The whole resolution as the TypeScript returns it.
    pub fn json(&self) -> Value {
        if self.resolved {
            return json!({ "kind": "resolved", "economics": self.answer });
        }
        let mut json = self.answer.clone();
        json["kind"] = "unavailable".into();
        json
    }

    /// `toEconomicsForPricingGoal`.
    pub fn for_goal(&self) -> Value {
        let facts = &self.answer["facts"];
        let mut goal = json!({
            "availability": if self.resolved { "resolved" } else { "unavailable" },
            "reason": self.answer["reason"],
            "currency": self.answer["currency"],
            "effectiveAt": self.answer["effectiveAt"],
            "dailyReturnHurdle": facts["dailyReturnHurdle"],
        });
        if self.resolved {
            // The platform fee and the seller's handling.
            for name in &FACT_NAMES[..6] {
                goal[*name] = facts[*name]["effectiveValue"].clone();
            }
        }
        goal
    }
}
