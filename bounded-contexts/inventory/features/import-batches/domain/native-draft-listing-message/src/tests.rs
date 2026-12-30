//! Marketplace's `inventory-draft-consumer-runner` compares what is read of a
//! message with the incumbent.
use super::*;
use serde_json::json;

const CONTRACT: &str =
    include_str!("../../../../../../../contracts/inventory-draft-listing/index.ts");

#[test]
fn the_contract_is_the_text_this_follows() {
    let text = CONTRACT.replace('\r', "");
    let end = text
        .find("export type InventoryDraftListingMessage")
        .unwrap();
    assert_eq!(
        hash(&text[..end]),
        "b49291d729f43c70056a799ddf3fc7880c15dca92c409852aa34be145e5a2515"
    );
}

#[test]
fn a_text_has_at_most_256_characters_once_it_is_trimmed() {
    for one in ["a", "\u{1f409}"] {
        let longest = one.repeat(256);
        assert_eq!(text(&json!(format!(" {longest} "))), Some(json!(longest)));
        assert_eq!(text(&json!(one.repeat(257))), None);
    }
    assert_eq!(text(&json!(" \u{feff}")), None);
}

#[test]
fn a_stored_message_reads_as_it_was_written() {
    let owner = Authority {
        tenant_id: "tnt_1".into(),
        account_id: "acc_1".into(),
        performed_by_user_id: "usr_1".into(),
    };
    let given = json!({
        "schemaVersion": VERSION,
        "messageId": "imr_1",
        "authority": { "tenantId": "tnt_1", "accountId": "acc_1", "performedByUserId": "usr_1" },
        "snapshot": {
            "importBatchId": "imb_1",
            "importRowId": "imr_1",
            "committedAt": "2026-12-24T10:00:00.1239+02:00",
            "inventoryItemId": "inv_1",
            "catalogItemId": "cat_1",
            "productId": " cat_1:: ",
            "selectedOptions": [
                { "dimensionId": "finish", "optionId": " foil " },
                { "dimensionId": "Condition", "optionId": "nm" },
            ],
            "storageLocationId": "loc_1",
            "storageLocationName": " Shelf A ",
            "shipFromCode": "US-MN",
            "shipFromAddress": {
                "name": "Fixture Shop", "line1": "1 Test Way", "city": "Testville",
                "state": "MN", "postalCode": "55001", "country": "US",
            },
            "totalQuantity": 4,
            "acquisitionCostAmount": "007.5",
            "priceAmount": "0012.5",
            "priceCurrencyCode": " usd ",
            "quantityCap": 3,
        },
    });
    let message = Message::read(&given, &owner).unwrap();
    assert_ne!(*message.json(), given);
    let again = Message::read(message.json(), &owner).unwrap();
    assert_eq!(again.json(), message.json());
    assert_eq!(again.intent, message.intent);
}
