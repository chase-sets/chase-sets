use super::*;

#[test]
fn what_asks_stripe_is_native_only_with_an_account_there() {
    const TEST: &str = "sk_test_fixture";
    const LIVE: &str = "sk_live_fixture";
    let told = |more: &[(&str, &str)]| {
        let own = [
            (CONTEXTS, "settlement,payments,checkout"),
            ("CHASE_SETS_CHECKOUT_CLOSED", "false"),
        ];
        let vars = [&NATIVE[..], &own, more].concat();
        let var = |name: &str| {
            let mut set = vars.iter().rev();
            let found = set.find(|(key, _)| *key == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        Config::from(var, crate::CONTEXTS)
    };
    let is_native = |config: &Config, method: &Method, path: &str| {
        let none = HeaderMap::new();
        config.ownership.route(method, path, None, &none).is_some()
    };
    let key = (STRIPE_KEY, TEST);
    for (more, has_account) in [
        (&[][..], false),
        (&[(STRIPE_KEY, " ")], false),
        (&[(PUBLISHABLE_KEY, "pk_seed_offline")], false),
        (&[key], true),
        (&[key, (PUBLISHABLE_KEY, "pk_test_fixture")], true),
        (&[key, (STRIPE_BASE, "http://127.0.0.1:12111")], true),
        (&[key, (STRIPE_ACCOUNTS, "v1")], true),
        // Without a key nobody asks which interface it is.
        (&[(STRIPE_ACCOUNTS, "v3")], false),
        (&[(STRIPE_KEY, "rk_test_fixture")], true),
        (
            &[
                (STRIPE_KEY, LIVE),
                (PUBLISHABLE_KEY, "pk_live_fixture"),
                ("DEPLOYMENT_ENVIRONMENT", "production"),
            ],
            true,
        ),
    ] {
        // Payments' routes tell browsers the key.
        let more = [&[(PUBLISHABLE_KEY, "pk_test_fixture")], more].concat();
        let config = told(&more).unwrap();
        assert_eq!(config.stripe.is_some(), has_account, "{more:?}");
        let accounts = if more.contains(&(STRIPE_ACCOUNTS, "v1")) {
            AccountsApi::V1
        } else {
            AccountsApi::V2
        };
        assert!(
            config
                .stripe
                .as_ref()
                .is_none_or(|stripe| stripe.accounts() == accounts)
        );
        for (method, path) in ASKING_STRIPE.iter().copied().flatten() {
            assert_eq!(is_native(&config, method, path), has_account, "{path}");
        }
        let payment = "/api/marketplace/account/payments/pay_1";
        let asked = |query| {
            let none = HeaderMap::new();
            let route = config.ownership.route(&Method::GET, payment, query, &none);
            route.is_some()
        };
        assert_eq!(asked(Some("readProcessorStatus=1")), has_account);
        assert!(asked(Some("readProcessorStatus=0")) && asked(None));
        // No broader route of the context answers for one that was handed back.
        assert!(is_native(
            &config,
            &Method::GET,
            "/api/settlement/payouts/pay_1"
        ));
        // The publishable key is for everybody.
        let said = format!("{config:?}");
        assert!(
            !["sk_", "rk_"].iter().any(|key| said.contains(key)),
            "{more:?}"
        );
    }
    let webhooks = [
        chase_sets_settlement_api::WEBHOOK,
        chase_sets_payments_api::WEBHOOK,
    ];
    let secrets = [
        (CONNECT_SECRET, CONNECT_SECRETS_BEFORE),
        (PAYMENTS_SECRET, PAYMENTS_SECRETS_BEFORE),
    ];
    for (at, (now, before)) in secrets.into_iter().enumerate() {
        let secret = (now, "whsec_fixture");
        for (more, is_heard) in [
            (&[secret][..], false),
            (&[key], false),
            (&[key, (now, " ")], false),
            (&[key, (before, "whsec_fixture")], false),
            (&[key, secret], true),
            (&[key, secret, (before, "whsec_1, ,")], true),
        ] {
            let more = [&[(PUBLISHABLE_KEY, "pk_test_fixture")], more].concat();
            let config = told(&more).unwrap();
            let heard = webhooks.map(|webhook| is_native(&config, &Method::POST, webhook));
            // Each secret is for its own reports alone.
            assert_eq!(heard, [0, 1].map(|of| is_heard && of == at), "{more:?}");
            assert!(!format!("{config:?}").contains("whsec"), "{more:?}");
        }
    }
    // Who does all of it says how it is set up.
    let all = [
        key,
        (CONNECT_SECRET, "whsec_fixture"),
        (PAYMENTS_SECRET, "whsec_fixture"),
        ("DEPLOYMENT_ENVIRONMENT", "test"),
    ];
    let mode = chase_sets_payments_api::MODE;
    let is_told = |vars: &[(&str, &str)]| {
        let own = [&[(PUBLISHABLE_KEY, "pk_test_fixture")], vars].concat();
        is_native(&told(&own).unwrap(), &Method::GET, mode)
    };
    assert!(is_told(&all));
    for without in 0..all.len() {
        let mut some = all.to_vec();
        some.remove(without);
        assert!(!is_told(&some), "{some:?}");
    }
    let production = ("DEPLOYMENT_ENVIRONMENT", "production");
    for (more, refused) in [
        (
            &[(STRIPE_KEY, "fixture-key")][..],
            StripeRefused::NoSecretKey,
        ),
        (
            &[(STRIPE_KEY, "sk_test_fixture two")],
            StripeRefused::NoSecretKey,
        ),
        (
            &[key, (PUBLISHABLE_KEY, "pk_seed_offline")],
            StripeRefused::NoPublishableKey,
        ),
        (
            &[key, (PUBLISHABLE_KEY, "pk_live_fixture")],
            StripeRefused::Mismatch,
        ),
        (&[(STRIPE_KEY, LIVE)], StripeRefused::LiveOutsideProduction),
        (
            &[(STRIPE_KEY, LIVE), ("DEPLOYMENT_ENVIRONMENT", "staging")],
            StripeRefused::LiveOutsideProduction,
        ),
        (&[key, production], StripeRefused::TestInProduction),
        (
            &[(STRIPE_KEY, "rk_live_fixture"), production],
            StripeRefused::RestrictedInProduction,
        ),
        (&[key, (STRIPE_ACCOUNTS, "v3")], StripeRefused::Accounts),
        (
            &[key, (STRIPE_BASE, "http://stripe.example.test")],
            StripeRefused::Address,
        ),
    ] {
        let error = told(more).unwrap_err();
        let said = error.to_string();
        assert!(!said.contains("fixture"), "{said}");
        assert_eq!(error, ConfigRefused::Stripe(refused), "{more:?}");
    }
}
