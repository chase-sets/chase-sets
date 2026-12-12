use discovery_seller_overlay::{
    SellerOverlayRead,
    offer_matches::{
        AccountOfferMatchRow, InvalidOfferMatch, map_offer_matches, read_offer_matches,
    },
};
use serde_json::{Value, json};

#[test]
fn uses_the_shared_rank_contract_and_binds_actor_and_canonical_item() {
    let fixture: Value =
        serde_json::from_str(include_str!("../offer-matches-fixture.json")).unwrap();
    let actor = fixture["account"].as_str().unwrap();
    let item = fixture["catalogItem"].as_str().unwrap();
    let query = read_offer_matches(&SellerOverlayRead {
        account_id: actor,
        catalog_item_id: item,
        selected_listing_id: Some("irrelevant"),
    });
    assert_eq!(query.params(), &[actor, item]);
    assert_eq!(
        query.sql(),
        include_str!("../src/sql/account_offer_matches.sql")
    );
    let rows = fixture["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| AccountOfferMatchRow {
            fields: json!({
                "offer_id": row[0],
                "can_fulfill": row[1],
                "price_currency_code": row[2],
                "price_amount": row[3],
                "quantity_requested": row[4],
                "created_at": row[5],
                "selected_options": { "unexpected": true },
            })
            .as_object()
            .unwrap()
            .clone(),
            created_at_millis: row[6].as_i64().unwrap(),
        })
        .collect();
    // The TS test independently verifies these keys against localeCompare.
    let order = fixture["localeOrder"].as_array().unwrap();
    let ranked = map_offer_matches(rows, |a, b| {
        if a == b {
            return std::cmp::Ordering::Equal;
        }
        let position = |text: &str| order.iter().position(|value| value == text).unwrap();
        position(a).cmp(&position(b))
    })
    .unwrap();
    assert_eq!(
        ranked
            .iter()
            .map(|row| &row["offer_id"])
            .collect::<Vec<_>>(),
        fixture["expected"]
            .as_array()
            .unwrap()
            .iter()
            .collect::<Vec<_>>()
    );
    for row in ranked {
        assert_eq!(row["selected_options"], json!([]));
        assert!(row["acceptance_terms"].is_null());
        let original = fixture["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|original| original[0] == row["offer_id"])
            .unwrap();
        assert_eq!(row["price_amount"], original[3]);
        assert_eq!(row["created_at"], original[5]);
    }
}

#[test]
fn missing_rank_fields_fail_instead_of_looking_like_empty_matches() {
    let rows = vec![AccountOfferMatchRow {
        fields: Default::default(),
        created_at_millis: 0,
    }];
    assert_eq!(
        map_offer_matches(rows, str::cmp),
        Err(InvalidOfferMatch::Field("can_fulfill"))
    );
}
