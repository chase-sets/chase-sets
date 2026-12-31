//! How this process is set up with Stripe, which anybody may ask: `createPaymentProviderModeRoutes`. It
//! tells of settings only. Stripe is not asked, and nothing stored is read.

use crate::setups::FAILED;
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
mod tests {
    use super::*;
    use chase_sets_stripe::webhooks::Secrets;

    fn heard(key: &str) -> Stripe {
        let secrets = || Secrets::new(["whsec_fixture"]);
        let stripe = Stripe::new(key, None).unwrap();
        stripe.hearing(secrets()).hearing_payments(secrets())
    }

    #[test]
    fn only_a_process_that_does_all_of_it_tells_how_it_is_set_up() {
        let secrets = || Secrets::new(["whsec_fixture"]);
        let alone = || Stripe::new("sk_test_fixture", None).unwrap();
        for stripe in [
            None,
            Some(alone()),
            Some(alone().hearing(secrets())),
            Some(alone().hearing_payments(secrets())),
        ] {
            assert!(!is_told_here(stripe.as_ref(), Some("test")));
            let answer = told(stripe.as_ref(), Some("test"));
            assert_eq!(answer.status, StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(answer.body["error"]["code"], UNAVAILABLE);
        }
        let all = heard("sk_test_fixture");
        for environment in [None, Some(""), Some("prod"), Some("Test")] {
            assert!(!is_told_here(Some(&all), environment), "{environment:?}");
        }
    }

    #[test]
    fn the_key_says_whether_it_is_live() {
        for (key, mode, environment) in [
            ("sk_test_fixture", "test", "staging"),
            ("rk_test_fixture", "test", "remote-dev"),
            ("sk_live_fixture", "live", "production"),
        ] {
            let answer = told(Some(&heard(key)), Some(environment));
            assert_eq!(answer.status, StatusCode::OK);
            let body = answer.body.as_object().unwrap();
            let names: Vec<&str> = body.keys().map(String::as_str).collect();
            let wanted = [
                "mode",
                "paymentProcessorKind",
                "moneyMovementKind",
                "deploymentEnvironment",
                "observedAt",
            ];
            assert_eq!(names, wanted);
            assert_eq!(body["mode"], mode);
            assert_eq!(body["deploymentEnvironment"], environment);
            assert!(!answer.body.to_string().contains("fixture"));
        }
    }
}
