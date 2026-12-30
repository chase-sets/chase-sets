use super::*;

const UNCOUNTED: &str = "Sell list quantity must be a positive whole number.";
const TOO_MANY: &str = "Sell list quantity must be at most 2147483647.";

fn price(amount: &str) -> Price {
    Price {
        amount: Some(amount.into()),
        currency: Some("usd".into()),
        version: Some(3),
    }
}

fn offer() -> Sale {
    Sale {
        is_offer: true,
        terms: Terms {
            offer: Some("ofr_1".into()),
            listing: Some("lst_1".into()),
            buyer: Some("acc_2".into()),
            buyer_name: Some(" ".into()),
            quantity: 2.0,
            offered: price("7.50"),
            listed: price("9.99"),
        },
        ..product()
    }
}

fn product() -> Sale {
    Sale {
        item: " cat_1 ".into(),
        product: "cat_1::".into(),
        title: "Weedle".into(),
        options: vec![("b".into(), "1".into()), ("A".into(), "2".into())],
        terms: Terms {
            quantity: 1.0,
            ..Terms::default()
        },
        ..Sale::default()
    }
}

impl List {
    fn after(&mut self, event: Result<NewEvent, Refused>) {
        let event = event.unwrap();
        let data = event.payload.as_object().unwrap();
        self.take(event.kind, data).unwrap();
    }
}

#[test]
fn a_line_says_what_was_read_of_its_offer() {
    let mut list = List::default();
    list.after(list.add("acc_1", "sll_1", &offer()));
    let line = Value::Object(list.lines[0].clone());
    assert_eq!(
        line,
        json!({
            "sellerAccountId": "acc_1", "lineId": "sll_1", "lineType": "selected-offer", "offerId": "ofr_1",
            "listingId": "lst_1", "buyerAccountId": "acc_2", "buyerDisplayName": null,
            "offerPriceAmount": "7.50", "offerPriceCurrencyCode": "USD", "offerStreamVersion": 3,
            "listingPriceAmount": "9.99", "listingPriceCurrencyCode": "USD", "listingStreamVersion": 3,
            "catalogItemId": "cat_1", "productId": "cat_1::", "itemTitle": "Weedle", "itemSubtitle": null,
            "selectedOptions": [{ "dimensionId": "A", "optionId": "2" }, { "dimensionId": "b", "optionId": "1" }],
            "productSummary": null, "quantity": 2, "fallbackMode": "none", "minimumListingPriceAmount": null,
        })
    );
    assert_eq!(list.same(&offer()), Some(&list.lines[0]));
    assert_eq!(list.same(&product()), None);
    assert!(offer().terms.are_of(&list.lines[0]));
    let mut dearer = offer();
    dearer.terms.offered = price("8.00");
    assert!(!dearer.terms.are_of(&list.lines[0]));
    // One that names no Listing has read nothing.
    dearer.terms.listing = None;
    assert!(dearer.terms.are_of(&list.lines[0]));
}

#[test]
fn a_line_that_is_not_whole_is_refused() {
    let refused = |change: fn(&mut Sale)| {
        let mut sale = offer();
        change(&mut sale);
        List::default().add("acc_1", "sll_1", &sale).unwrap_err()
    };
    for (change, why) in [
        (
            (|sale| sale.terms.listing = Some(" ".into())) as fn(&mut Sale),
            UNNAMED,
        ),
        (|sale| sale.terms.offered.version = Some(0), INCOMPLETE),
        (|sale| sale.terms.listed.amount = None, INCOMPLETE),
        (
            |sale| sale.terms.listed.currency = Some("eur".into()),
            INCOMPLETE,
        ),
        (|sale| sale.terms.quantity = 1.5, UNCOUNTED),
        (|sale| sale.terms.quantity = f64::NAN, UNCOUNTED),
        (|sale| sale.terms.quantity = 2_147_483_648.0, TOO_MANY),
    ] {
        assert_eq!(refused(change), why);
    }
    let list = List {
        seller: Some("acc_2".into()),
        ..List::default()
    };
    assert_eq!(list.add("acc_1", "sll_1", &offer()).unwrap_err(), NOT_YOURS);
    assert_eq!(list.remove("sll_1").unwrap_err(), NO_LINE);
    assert_eq!(list.count("sll_1", 1.0).unwrap_err(), NO_LINE);
}

#[test]
fn a_product_is_the_same_only_under_the_same_wishes() {
    let mut list = List::default();
    list.after(list.add("acc_1", "sll_1", &product()));
    assert!(list.same(&product()).is_some());
    let mut wishes = product();
    wishes.minimum = Some("1.00".into());
    assert!(list.same(&wishes).is_none());
    let mut wishes = product();
    wishes.is_listed_else = true;
    assert!(list.same(&wishes).is_none());
    // An Offer nobody named is looked for as a product.
    let mut unnamed = offer();
    unnamed.terms.offer = None;
    assert!(list.same(&unnamed).is_some());
}

#[test]
fn what_was_sold_leaves_the_list() {
    let mut list = List::default();
    for line in ["sll_1", "sll_2", "sll_3"] {
        list.after(list.add("acc_1", line, &product()));
    }
    list.after(list.count("sll_3", 5.0));
    let confirmed = json!({
        "sellerAccountId": "acc_1", "completedLineIds": ["sll_1"],
        "remainingLineQuantities": [{ "lineId": "sll_2", "quantity": 0 }, { "lineId": "sll_3", "quantity": 4 }],
    });
    list.take(CONFIRMED, confirmed.as_object().unwrap())
        .unwrap();
    let left: Vec<_> = list.lines.iter().map(quantity).collect();
    assert_eq!(left, [1.0, 4.0]);
    list.after(list.remove("sll_2"));
    assert!(list.line("sll_2").is_none() && list.line("sll_3").is_some());
    assert_eq!(list.take("checkout.sell-list.noted", &Row::new()), None);
}
