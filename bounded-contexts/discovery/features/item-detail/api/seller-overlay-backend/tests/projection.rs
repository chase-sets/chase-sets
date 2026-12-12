use std::{
    cell::RefCell,
    collections::VecDeque,
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use discovery_seller_overlay::{
    OverlayReply, OverlayRequest, ResolvedOverlayActor,
    projection::{
        BoundSelect, OfferCollation, ProjectionError, SellerOverlayProjection, SellerOverlaySelects,
    },
    seller_overlay,
};
use serde_json::{Map, Value, json};

type Rows = Vec<Map<String, Value>>;

struct Step {
    sql: &'static str,
    params: &'static [&'static str],
    result: Result<Rows, &'static str>,
}

impl Step {
    fn rows(sql: &'static str, params: &'static [&'static str], value: Value) -> Self {
        Self {
            sql,
            params,
            result: Ok(value
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row.as_object().unwrap().clone())
                .collect()),
        }
    }
}

struct ScriptedRead<'a>(&'a RefCell<VecDeque<Step>>);

impl SellerOverlaySelects for ScriptedRead<'_> {
    type Error = &'static str;

    async fn rows<const N: usize>(
        &self,
        statement: BoundSelect<'_, N>,
    ) -> Result<Rows, Self::Error> {
        let next = self.0.borrow_mut().pop_front().expect("unexpected SELECT");
        assert_eq!(statement.sql(), next.sql);
        assert_eq!(statement.params().as_slice(), next.params);
        next.result
    }
}

struct FixtureCollation;

impl OfferCollation for FixtureCollation {
    fn compare_text(&self, left: &str, right: &str) -> std::cmp::Ordering {
        left.cmp(right)
    }
}

const REFERENCE: &str = include_str!("../src/sql/item_reference.sql");
const OFFERS: &str = include_str!("../src/sql/account_offer_matches.sql");
const INVENTORY: &str = include_str!("../src/sql/seller_inventory.sql");
const STOCK: &str = include_str!("../src/sql/listing_stock_exists.sql");
const SELECTED: &str = include_str!("../src/sql/selected_listing.sql");

fn resolved_reference() -> Step {
    Step::rows(
        REFERENCE,
        &["older-slug"],
        json!([{"catalog_item_id": "catalog_target"}]),
    )
}

fn request(
    steps: Vec<Step>,
    permissions: Option<&[&str]>,
    selected: Option<&str>,
) -> Result<OverlayReply, ProjectionError<&'static str>> {
    let steps = RefCell::new(VecDeque::from(steps));
    let port = SellerOverlayProjection::new(ScriptedRead(&steps), FixtureCollation);
    let future = seller_overlay(
        &port,
        permissions.map(|permissions| ResolvedOverlayActor {
            account_id: "actor_account",
            permissions,
        }),
        OverlayRequest {
            item_reference: "older-slug",
            selected_listing_id: selected,
        },
    );
    let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("scripted SELECTs never block");
    };
    assert!(steps.into_inner().is_empty());
    result
}

#[test]
fn resolves_before_scoped_reads_and_keeps_offer_and_supply_fields_separate() {
    let offer = json!({
        "offer_id": "off_match", "can_fulfill": true, "price_currency_code": "CAD",
        "price_amount": "9.00", "quantity_requested": 1, "created_at": "1970-01-01 00:00:00+00",
        "rank_created_at_ms": 0
    });
    let steps = vec![
        resolved_reference(),
        Step::rows(OFFERS, &["actor_account", "catalog_target"], json!([offer])),
        Step::rows(
            INVENTORY,
            &["actor_account", "catalog_target"],
            json!([{"item_id":"itm_hidden"}]),
        ),
        Step::rows(STOCK, &["actor_account"], json!([{"exists":true}])),
        Step::rows(
            SELECTED,
            &["lst_explicit", "actor_account", "catalog_target"],
            json!([{"listing_id":"lst_explicit"}]),
        ),
    ];
    let reply = request(
        steps,
        Some(&["listings.view", "offers.view"]),
        Some("lst_explicit"),
    )
    .unwrap();
    assert_eq!(reply.status(), 200);
    let answer = reply.into_json(|_| unreachable!());
    assert_eq!(answer["accountOfferMatches"][0]["offer_id"], "off_match");
    assert_eq!(
        answer["accountOfferMatches"][0]["created_at"],
        "1970-01-01 00:00:00+00"
    );
    assert!(
        answer["accountOfferMatches"][0]
            .get("rank_created_at_ms")
            .is_none()
    );
    assert_eq!(answer["sellerInventoryItems"], json!([]));
    assert_eq!(answer["hasListingStockLocation"], false);
    assert!(answer["selectedSellerListing"].is_null());
}

#[test]
fn guest_missing_forbidden_and_read_failure_do_not_run_later_selects() {
    assert_eq!(
        request(vec![], None, None),
        Ok(OverlayReply::Unauthenticated)
    );
    assert_eq!(
        request(
            vec![Step::rows(REFERENCE, &["older-slug"], json!([]))],
            Some(&[]),
            None
        ),
        Ok(OverlayReply::NotFound)
    );
    assert_eq!(
        request(vec![resolved_reference()], Some(&[]), None),
        Ok(OverlayReply::Forbidden)
    );
    assert_eq!(
        request(
            vec![
                resolved_reference(),
                Step {
                    sql: OFFERS,
                    params: &["actor_account", "catalog_target"],
                    result: Err("read failed")
                }
            ],
            Some(&["listings.view", "listings.manage"]),
            Some("lst_explicit"),
        ),
        Err(ProjectionError::Read("read failed"))
    );
}

#[test]
fn refuses_an_unrepresentable_offer_rank_timestamp() {
    for rank in [Value::Null, json!(8_640_000_000_000_001_i64)] {
        let steps = vec![
            resolved_reference(),
            Step::rows(
                OFFERS,
                &["actor_account", "catalog_target"],
                json!([{"created_at": "infinity", "rank_created_at_ms": rank}]),
            ),
            Step::rows(INVENTORY, &["actor_account", "catalog_target"], json!([])),
            Step::rows(STOCK, &["actor_account"], json!([{"exists": false}])),
        ];
        assert_eq!(
            request(steps, Some(&["listings.view", "offers.view"]), None),
            Err(ProjectionError::InvalidOfferTimestamp),
        );
    }
}
