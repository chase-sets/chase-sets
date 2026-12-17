use super::*;
use crate::plan::PUBLISH;
use chase_sets_projection_runner::Fact;
use serde_json::json;

fn find<'a>(v: &'a serde_json::Value, key: &str, name: &str) -> Option<&'a serde_json::Value> {
    if v.get(key).and_then(|s| s.as_str()) == Some(name) {
        return Some(v);
    }
    v.as_array()
        .and_then(|a| a.iter().find_map(|v| find(v, key, name)))
        .or_else(|| {
            v.as_object()
                .and_then(|o| o.values().find_map(|v| find(v, key, name)))
        })
}

#[test]
fn binds_the_registered_manifest_contract_and_checkpoint() {
    let manifest: serde_json::Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let contract: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runner = find(&contract["runners"], "subscriptionName", SUBSCRIPTION).unwrap();
    assert!(REPLAY.valid());
    assert_eq!(runner["subscriptionVersion"], REPLAY.version);
    assert_eq!(runner["sourceContextName"], REPLAY.source);
    assert_eq!(runner["targetContextName"], REPLAY.target);
    assert_eq!(runner["projectionName"], REPLAY.projection);
    let mut actual: Vec<_> = runner["eventTypes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let mut handled: Vec<_> = runner["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let mut expected = EVENT_TYPES;
    actual.sort();
    handled.sort();
    expected.sort();
    assert_eq!(actual, expected);
    // Every subscribed type has a handler, so the unfiltered handler map adds nothing.
    assert_eq!(handled, expected);
    assert_eq!(runner["checkpointKey"], KEY);
    assert_eq!(runner["errorPolicy"], "strict-per-stream");
    assert_eq!(runner["checkpointBatchSize"], 100);
    assert_eq!(runner["inlineApply"], false);
    assert_eq!(runner["streamPrefixes"], "<undefined>");
    assert_eq!(REPLAY.checkpoint_stride.get(), 100);
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    let group = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["projectionName"] == REPLAY.projection)
        .unwrap();
    assert_eq!(group["resetStrategy"], "replay-only");
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(
        group
            .get("projectionRevision")
            .and_then(|r| r.as_u64())
            .unwrap_or(1),
        u64::from(REPLAY.revision)
    );
    assert_eq!(LEASE, format!("projection-group:discovery.{PROJECTION}"));
}

fn fact(kind: &str, stream: &str, payload: serde_json::Value) -> Fact {
    Fact {
        id: "fact".into(),
        stream: stream.into(),
        version: 3,
        position: 7,
        kind: kind.into(),
        payload,
        recorded_at: "2026-01-01T00:00:00.001Z".into(),
        occurred_at: "2026-01-01T00:00:00.000Z".into(),
        trace_id: None,
    }
}

#[test]
fn decodes_each_handler_as_the_incumbent_converts_its_fields() {
    let f = fact(
        OFFERS_DISABLED,
        "marketplace.seller-listing-availability-a",
        json!({"accountId":"acc"}),
    );
    assert_eq!(
        plan(&f).unwrap(),
        Some(Plan::Suppress {
            account: Some("acc"),
            away: true
        })
    );
    let f = fact(OFFERS_ENABLED, "s", json!({}));
    assert_eq!(
        plan(&f).unwrap(),
        Some(Plan::Suppress {
            account: None,
            away: false
        })
    );
    let f = fact(OFFER_RESUMED, "s", json!({"offerId":"off"}));
    assert_eq!(
        plan(&f).unwrap(),
        Some(Plan::Lifecycle {
            offer: "off".into(),
            status: "submitted"
        })
    );
    let f = fact(OFFER_WITHDRAWN, "s", json!({"offerId":null}));
    assert_eq!(
        plan(&f).unwrap(),
        Some(Plan::Lifecycle {
            offer: "".into(),
            status: "withdrawn"
        })
    );

    // The stream fallback replaces the first occurrence anywhere, as String.replace does.
    let f = fact(LISTING_PUBLISHED, "x-marketplace.listing-y", json!({}));
    assert_eq!(
        plan(&f).unwrap(),
        Some(Plan::Market {
            activity: "x-y".into(),
            creates: false,
            change: Ok(Change::ListingStatus(PUBLISH))
        })
    );
    let created = json!({
        "listingId":"lst","accountId":"acc","catalogItemId":"cat","productId":"prd",
        "selectedOptions":[{"b":1.5,"a":[true,null]}],"itemTitle":"T","productSummary":null,
        "priceAmount":"12.5","priceCurrencyCode":5,"quantityCap":3.0
    });
    let f = fact(LISTING_CREATED, "marketplace.listing-lst", created);
    let Some(Plan::Market {
        activity,
        creates: true,
        change: Ok(Change::ListingCreated(i)),
    }) = plan(&f).unwrap()
    else {
        panic!("created")
    };
    assert_eq!(activity, "lst");
    // The column is jsonb, which normalizes key order; the text must parse to the options.
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&i.options).unwrap(),
        json!([{"b":1.5,"a":[true,null]}])
    );
    assert_eq!((i.title, i.subtitle, i.summary), (Some("T"), None, None));
    // A non-string currency is null, never a refusal.
    assert_eq!(
        (i.price.as_str(), i.currency, i.quantity),
        ("12.5", None, 3)
    );
    let f = fact(
        OFFER_SUBMITTED,
        "s",
        json!({"offerId":"off","selectedOptions":{"x":1}}),
    );
    let Some(Plan::Market {
        change: Ok(Change::OfferSubmitted(i)),
        ..
    }) = plan(&f).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        (
            i.owner.as_str(),
            i.options.as_str(),
            i.price.as_str(),
            i.quantity
        ),
        ("", "[]", "0", 0)
    );

    // A field the incumbent would render with String() or Number() from another
    // type is refused only where the incumbent reads it: after its row check.
    let f = fact(
        LISTING_PRICE_UPDATED,
        "marketplace.listing-l",
        json!({"priceAmount":12}),
    );
    assert_eq!(
        plan(&f).unwrap(),
        Some(Plan::Market {
            activity: "l".into(),
            creates: false,
            change: Err(Refusal::Field("priceAmount"))
        })
    );
    let f = fact(
        LISTING_QUANTITY_CAP_UPDATED,
        "marketplace.listing-l",
        json!({"quantityCap":1.5}),
    );
    assert!(matches!(
        plan(&f).unwrap(),
        Some(Plan::Market {
            change: Err(Refusal::Field("quantityCap")),
            ..
        })
    ));
    for (kind, payload) in [
        (LISTING_PUBLISHED, json!({"listingId":7})),
        (OFFER_PAUSED, json!({"offerId":true})),
        (OFFERS_DISABLED, json!({"accountId":["a"]})),
    ] {
        assert!(plan(&fact(kind, "s", payload)).is_err(), "{kind}");
    }
    assert_eq!(
        plan(&fact("marketplace.listing.renamed", "s", json!({}))).unwrap(),
        None
    );
}

fn activity(side: Side) -> Activity {
    Activity {
        activity_id: "lst".into(),
        side,
        owner: Some("seller".into()),
        catalog: "cat_1".into(),
        product: "prd".into(),
        title: Some("  Bulbasaur ".into()),
        summary: Some("Holo".into()),
        price: "1234.50".into(),
        currency: Some("USD".into()),
        quantity: 1,
        status: if side == Side::Listing {
            "active".into()
        } else {
            "submitted".into()
        },
        owner_status: "active".into(),
        offers_away: false,
        availability: "available".into(),
    }
}

fn alert(side: Side, threshold: Option<&str>) -> Candidate {
    Candidate {
        alert_id: "pa".into(),
        account_id: "buyer".into(),
        side,
        threshold: threshold.map(Into::into),
        threshold_currency: Some("USD".into()),
    }
}

#[test]
fn notifies_on_the_incumbent_transitions_only() {
    let next = activity(Side::Listing);
    let any = alert(Side::Listing, None);
    assert!(should_notify(&any, None, &next));
    // Already active: an open alert does not repeat.
    assert!(!should_notify(&any, Some(&next), &next));
    let mut inactive = next.clone();
    inactive.status = "paused".into();
    assert!(should_notify(&any, Some(&inactive), &next));
    // The owner never hears about their own listing.
    let mut own = any.clone();
    own.account_id = "seller".into();
    assert!(!should_notify(&own, None, &next));
    let changes: [fn(&mut Activity); 5] = [
        |a: &mut Activity| a.currency = Some("usd".into()),
        |a: &mut Activity| a.currency = Some(String::new()),
        |a: &mut Activity| a.quantity = 0,
        |a: &mut Activity| a.availability = "unavailable".into(),
        |a: &mut Activity| a.owner_status = "suspended".into(),
    ];
    for change in changes {
        let mut a = next.clone();
        change(&mut a);
        assert!(!should_notify(&any, None, &a));
    }
    // A threshold crossing on an active listing notifies; staying under does not.
    let under = alert(Side::Listing, Some("1300"));
    let mut dear = next.clone();
    dear.price = "1400.00".into();
    assert!(should_notify(&under, Some(&dear), &next));
    assert!(!should_notify(&under, Some(&next), &next));
    assert!(!should_notify(&under, None, &dear));
    let mut other = under.clone();
    other.threshold_currency = Some("CAD".into());
    assert!(!should_notify(&other, None, &next));
    // Offers match at or above the threshold, and Away silences them.
    let offer = activity(Side::Offer);
    assert!(should_notify(
        &alert(Side::Offer, Some("1234.5")),
        None,
        &offer
    ));
    assert!(!should_notify(
        &alert(Side::Offer, Some("1234.51")),
        None,
        &offer
    ));
    let mut away = offer.clone();
    away.offers_away = true;
    assert!(!should_notify(&alert(Side::Offer, None), None, &away));
    // An amount money parsing refuses never matches a threshold.
    assert!(!should_notify(
        &alert(Side::Listing, Some("1e3")),
        None,
        &next
    ));
}

#[test]
fn formats_money_as_the_default_locale_does() {
    for (amount, text) in [
        ("1234.50", "$1,234.50"),
        ("0.05", "$0.05"),
        ("-1234567.00", "-$1,234,567.00"),
        ("999.9", "$999.90"),
        ("9999999999.99", "$9,999,999,999.99"),
    ] {
        assert_eq!(format_money(amount, "USD").unwrap(), text);
    }
    // Amounts money parsing refuses fall back to the amount and code.
    assert_eq!(format_money("lots", "USD").unwrap(), "lots USD");
    assert_eq!(
        format_money("10000000000.00", "USD").unwrap(),
        "10000000000.00 USD"
    );
    assert_eq!(format_money("1.00", "EUR"), Err(Refusal::Unrendered));
}

#[test]
fn renders_the_incumbent_message_and_delivery() {
    let mut next = activity(Side::Offer);
    next.activity_id = "off 1".into();
    next.catalog = "cat é".replace(' ', "_");
    let m = message(&alert(Side::Offer, None), &next, "trace").unwrap();
    assert_eq!(m.idempotency_key, "discovery:product-alert:pa:off 1");
    assert_eq!(
        m.delivery_id,
        "notification-delivery:v1:discovery%3Aproduct-alert%3Apa%3Aoff%201:web:1"
    );
    assert_eq!(
        m.channel_json,
        r#"{"channel":"web","recipient":{"accountId":"buyer"},"title":"Product Alert: demand for Bulbasaur","body":"Holo has matching demand at $1,234.50.","actionHref":"/items/cat_%C3%A9?market=sell"}"#
    );
    assert_eq!(
        m.message_json,
        format!(
            r#"{{"messageType":"discovery.product-alert.offer","criticality":"commerce","category":"product-alerts","recipientAccountId":"buyer","title":"Product Alert: demand for Bulbasaur","body":"Holo has matching demand at $1,234.50.","actionHref":"/items/cat_%C3%A9?market=sell","templateId":"product_alert_offer","templateVersion":1,"locale":"en","templateData":{{"alertId":"pa","activityId":"off 1","itemTitle":"Bulbasaur","productSummary":"Holo","priceAmount":"1234.50","priceCurrencyCode":"USD"}},"channels":[{}],"idempotencyKey":"discovery:product-alert:pa:off 1","correlationId":"trace","actor":{{"userId":null,"accountId":"buyer"}}}}"#,
            m.channel_json
        )
    );
    let mut listing = activity(Side::Listing);
    listing.title = Some(" \u{feff}".into());
    listing.summary = None;
    let m = message(&alert(Side::Listing, None), &listing, "evt").unwrap();
    assert!(m.message_json.contains(r#""title":"Product Alert: A watched product","body":"The selected product is available at $1,234.50.","actionHref":"/items/cat_1","#));
    assert!(
        m.message_json
            .contains(r#""itemTitle":"A watched product","productSummary":null,"#)
    );
    for catalog in [
        "",
        ".",
        "..",
        "a/b",
        "a%b",
        "a b",
        "a?b",
        "a#b",
        "a\\b",
        &"x".repeat(257),
    ] {
        listing.catalog = catalog.into();
        assert_eq!(
            message(&alert(Side::Listing, None), &listing, "e"),
            Err(Refusal::Link),
            "{catalog}"
        );
    }
    listing.catalog = "\u{1f600}".repeat(128);
    assert!(message(&alert(Side::Listing, None), &listing, "e").is_ok());
    listing.catalog = "\u{1f600}".repeat(129);
    assert_eq!(
        message(&alert(Side::Listing, None), &listing, "e"),
        Err(Refusal::Link)
    );
}
