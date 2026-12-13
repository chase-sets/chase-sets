use discovery_seller_overlay::{collation::EnglishOfferCollation, projection::OfferCollation};
use serde_json::Value;

#[test]
fn native_en_us_collation_matches_the_incumbent_fixture() {
    let fixture: Value =
        serde_json::from_str(include_str!("../offer-collation-fixture.json")).unwrap();
    assert_eq!(fixture["locale"], "en-US");
    let collator = EnglishOfferCollation::try_new().unwrap();
    for group in fixture["groups"].as_array().unwrap() {
        let entries: Vec<_> = group
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
            .flat_map(|(rank, set)| {
                set.as_array()
                    .unwrap()
                    .iter()
                    .map(move |text| (rank, text.as_str().unwrap()))
            })
            .collect();
        for &(left_rank, left) in &entries {
            for &(right_rank, right) in &entries {
                assert_eq!(
                    collator.compare_text(left, right),
                    left_rank.cmp(&right_rank),
                    "en-US ordering for {left:?} versus {right:?}",
                );
            }
        }
    }
}
