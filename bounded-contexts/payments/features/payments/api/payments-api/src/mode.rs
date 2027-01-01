//! How this process is set up with Stripe, which anybody may ask: `createPaymentProviderModeRoutes`. It
//! tells of settings only. Stripe is not asked, and nothing stored is read.

use chase_sets_api_mounts::Answer;
use chase_sets_event_store::now;
use chase_sets_stripe::Stripe;
use http::StatusCode;
use serde_json::json;

/// `DEPLOYMENT_ENVIRONMENTS`
pub(crate) const ENVIRONMENTS: [&str; 7] = [
    "production",
    "staging",
    "preview",
    "test",
    "dev",
    "local",
    "remote-dev",
];
pub(crate) const FAILED: &str = "Request failed.";
pub(crate) const UNAVAILABLE: &str = "payment_provider_mode_observation_unavailable";

/// Whether this process does all that the platform does at Stripe, and so may say how that is set up. While
/// the TypeScript API does a part of it, it is that one's to tell.
pub fn is_told_here(stripe: Option<&Stripe>, environment: Option<&str>) -> bool {
    let hears_all = |stripe: &Stripe| stripe.payments().is_some() && stripe.connect().is_some();
    stripe.is_some_and(hears_all) && environment.is_some_and(|name| ENVIRONMENTS.contains(&name))
}

pub(crate) fn told(stripe: Option<&Stripe>, environment: Option<&str>) -> Answer {
    let Some(stripe) = stripe.filter(|stripe| is_told_here(Some(stripe), environment)) else {
        return Answer::refused(StatusCode::INTERNAL_SERVER_ERROR, UNAVAILABLE, Some(FAILED));
    };
    Answer::ok(json!({
        "mode": if stripe.is_live() { "live" } else { "test" },
        "paymentProcessorKind": "stripe",
        "moneyMovementKind": "stripe",
        "deploymentEnvironment": environment,
        "observedAt": now(),
    }))
}

#[cfg(test)]
mod tests;
