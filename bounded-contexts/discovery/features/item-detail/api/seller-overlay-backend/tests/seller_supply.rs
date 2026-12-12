use discovery_seller_overlay::{
    SellerOverlayRead,
    seller_supply::{SellerSupplyReads, map_seller_supply},
};
use serde_json::{Map, Value};

#[test]
fn binds_seller_scoped_reads_and_projects_the_shared_rows() {
    let fixture: Value =
        serde_json::from_str(include_str!("../seller-supply-fixture.json")).unwrap();
    let account = fixture["account"].as_str().unwrap();
    let catalog_item = fixture["catalogItem"].as_str().unwrap();
    let inventory_rows = fixture["inventoryRows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row.as_object().unwrap().clone())
        .collect::<Vec<Map<String, Value>>>();
    for case in fixture["cases"].as_array().unwrap() {
        let selection = case["selection"].as_str();
        let reads = SellerSupplyReads::for_overlay(&SellerOverlayRead {
            account_id: account,
            catalog_item_id: catalog_item,
            selected_listing_id: selection,
        });
        assert_eq!(reads.inventory.params(), &[account, catalog_item]);
        assert_eq!(reads.stock_location.params(), &[account]);
        assert_eq!(
            reads.selected_listing.as_ref().map(|read| read.params()),
            selection
                .filter(|id| !id.is_empty())
                .map(|id| [id, account, catalog_item])
                .as_ref()
        );
        assert_eq!(
            reads.inventory.sql(),
            include_str!("../src/sql/seller_inventory.sql")
        );
        assert_eq!(
            reads.stock_location.sql(),
            include_str!("../src/sql/listing_stock_exists.sql")
        );
        if let Some(read) = reads.selected_listing {
            assert_eq!(read.sql(), include_str!("../src/sql/selected_listing.sql"));
        }

        let reply = map_seller_supply(
            inventory_rows.clone(),
            case["stockRow"].as_bool(),
            case["listingRow"].as_object().cloned(),
        );
        assert_eq!(Value::Array(reply.inventory), fixture["inventory"]);
        assert_eq!(Value::Bool(reply.has_listing_stock_location), case["stock"]);
        assert_eq!(
            reply.selected_listing.unwrap_or(Value::Null),
            case["listing"]
        );
    }
}
