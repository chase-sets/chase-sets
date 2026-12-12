use std::{
    cell::RefCell,
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use discovery_seller_overlay::*;
use serde_json::{Value, json};

struct ReadFixture<'a> {
    catalog_item_id: Option<&'a str>,
    response: &'a Value,
    calls: RefCell<Vec<Value>>,
    fail_overlay: bool,
}

impl SellerOverlayReader for ReadFixture<'_> {
    type Error = &'static str;

    async fn resolve_catalog_item_id(
        &self,
        reference: &str,
    ) -> Result<Option<String>, Self::Error> {
        self.calls
            .borrow_mut()
            .push(json!({"reference": reference}));
        Ok(self.catalog_item_id.map(str::to_owned))
    }

    async fn read_seller_overlay(
        &self,
        read: SellerOverlayRead<'_>,
    ) -> Result<SellerOverlay, Self::Error> {
        self.calls.borrow_mut().push(json!({
            "accountId": read.account_id,
            "catalogItemId": read.catalog_item_id,
            "selectedListingId": read.selected_listing_id,
        }));
        if self.fail_overlay {
            return Err("read failed");
        }
        Ok(SellerOverlay {
            account_offer_matches: self.response["accountOfferMatches"]
                .as_array()
                .unwrap()
                .clone(),
            seller_inventory_items: self.response["sellerInventoryItems"]
                .as_array()
                .unwrap()
                .clone(),
            has_listing_stock_location: true,
            selected_seller_listing: Some(self.response["selectedSellerListing"].clone()),
        })
    }
}

fn run<F: Future>(future: F) -> F::Output {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("fixture readers must settle immediately"),
    }
}

#[test]
fn follows_incumbent_status_projection_order_actor_binding_and_redaction() {
    let fixture: Value = serde_json::from_str(include_str!("../route-fixture.json")).unwrap();
    let account = fixture["actorAccount"].as_str().unwrap();
    let item = fixture["catalogItemId"].as_str().unwrap();
    let reference = fixture["reference"].as_str().unwrap();
    let present = &fixture["present"];
    for case in fixture["cases"].as_array().unwrap() {
        let status = case["status"].as_u64().unwrap();
        let mut expected_calls = Vec::new();
        let permissions: Option<Vec<&str>> = case["permissions"].as_array().map(|permissions| {
            permissions
                .iter()
                .map(|permission| permission.as_str().unwrap())
                .collect()
        });
        let actor = permissions.as_ref().map(|permissions| {
            expected_calls.push(json!({"reference": reference}));
            ResolvedOverlayActor {
                account_id: account,
                permissions,
            }
        });
        let reader = ReadFixture {
            catalog_item_id: (case["exists"] == true).then_some(item),
            response: present,
            calls: RefCell::default(),
            fail_overlay: false,
        };
        let reply = run(seller_overlay(
            &reader,
            actor,
            OverlayRequest {
                item_reference: reference,
                selected_listing_id: case["selected"].as_str(),
            },
        ))
        .unwrap();
        assert_eq!(u64::from(reply.status()), status, "{}", case["name"]);
        let body = reply.into_json(|key| {
            assert_eq!(case["key"], key, "{}", case["name"]);
            "translation from host".to_owned()
        });
        let expected = if status == 200 {
            expected_calls.push(json!({"accountId": account, "catalogItemId": item, "selectedListingId": case["selected"]}));
            let mut visible = present.clone();
            if case["offers"] == false {
                visible["accountOfferMatches"] = json!([]);
            }
            if case["seller"] == false {
                visible["sellerInventoryItems"] = json!([]);
                visible["hasListingStockLocation"] = json!(false);
                visible["selectedSellerListing"] = Value::Null;
            }
            visible
        } else {
            json!({"error": {"code": case["error"], "message": "translation from host"}})
        };
        assert_eq!(body, expected, "{}", case["name"]);
        assert_eq!(
            reader.calls.into_inner(),
            expected_calls,
            "{}",
            case["name"]
        );
    }
}

#[test]
fn a_failed_owner_read_cannot_look_like_an_empty_overlay() {
    let reader = ReadFixture {
        catalog_item_id: Some("cat_canonical"),
        response: &Value::Null,
        calls: RefCell::default(),
        fail_overlay: true,
    };
    assert_eq!(
        run(seller_overlay(
            &reader,
            Some(ResolvedOverlayActor {
                account_id: "acct_signed_in",
                permissions: &["listings.view", "listings.manage"]
            }),
            OverlayRequest {
                item_reference: "public-slug",
                selected_listing_id: None
            }
        )),
        Err("read failed"),
    );
}
