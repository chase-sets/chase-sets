//! What a dry run says of each listing of a round, from `dry-run.ts`.
use chase_sets_pricing_repricing_round_planner::{
    Action, Evaluation, Policy, Refusal, Round, market_source, money::cents, plan_round,
};
use serde_json::{Value, json};

/// A listing the candidate would price.
#[derive(Clone, Debug, PartialEq)]
pub struct Traced {
    /// `RepricingPolicyListingTrace`.
    pub trace: Value,
    /// How far its price would move, in cents.
    pub delta: Option<i128>,
    /// The price it would then have.
    pub effective: String,
}

/// The listings of a round in its order, as the candidate would leave them.
pub fn traced(round: &Round, at: &str, policy: &Policy) -> Result<Vec<Traced>, Refusal> {
    let evaluations = plan_round(round, at, policy)?.evaluations;
    let listings = round.listings.iter().zip(&evaluations);
    let traced = listings.map(|(listing, own)| {
        let current = &own.current_price_amount;
        let target = own.target_price_amount.as_ref();
        let delta = match target {
            Some(target) => Some(cents(target)? - cents(current)?),
            None => None,
        };
        let changed = target.filter(|_| own.action == Action::UpdatePrice);
        Ok(Traced {
            trace: own.trace(
                outcome(own),
                json!(own.skip_reason),
                market_source(round, listing),
            ),
            delta,
            effective: changed.unwrap_or(current).clone(),
        })
    });
    traced.collect()
}

fn outcome(own: &Evaluation) -> &'static str {
    match own.action {
        Action::UpdatePrice => "changed",
        Action::Pause => "pause-requested",
        Action::NotifyOnly => "notify-only",
        Action::Hold | Action::NoReprice => "skipped",
    }
}
