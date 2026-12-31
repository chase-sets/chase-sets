use super::*;

#[test]
fn a_key_says_what_it_is_for_and_is_never_printed() {
    let kind = |key| key_kind(key).map(|kind| (kind.is_live, kind.is_restricted));
    for (key, told) in [
        ("sk_test_fixture", Some((false, false))),
        ("sk_live_fixture", Some((true, false))),
        ("rk_test_fixture", Some((false, true))),
        ("rk_live_fixture", Some((true, true))),
        ("pk_test_fixture", None),
        ("SK_TEST_fixture", None),
        ("fixture-key", None),
        ("", None),
    ] {
        assert_eq!(kind(key), told, "{key}");
    }
    for (key, told) in [
        ("pk_test_fixture", Some(false)),
        ("pk_live_fixture", Some(true)),
        ("pk_seed_offline", None),
        ("sk_live_fixture", None),
        ("", None),
    ] {
        assert_eq!(is_live_publishable(key), told, "{key}");
    }
    let stripe = Stripe::new("sk_test_fixture", None).unwrap();
    assert_eq!(format!("{stripe:?}"), "Stripe { .. }");
}

#[test]
fn the_beginnings_of_a_secret_key_are_the_incumbent_s() {
    let schema = include_str!("../../../../platform-runtime/config-schema.ts");
    for start in ["sk_test_", "sk_live_", "rk_test_", "rk_live_"] {
        assert!(schema.contains(&format!("secretKey.startsWith(\"{start}\")")));
    }
    assert_eq!(schema.matches("secretKey.startsWith(").count(), 4);
}
