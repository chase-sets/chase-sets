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
