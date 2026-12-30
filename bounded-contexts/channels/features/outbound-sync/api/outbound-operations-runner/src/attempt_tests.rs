//! The attempts on one eBay listing, against a stand-in that remembers what was
//! changed on it (`ebay-publication/tests/{ebay-publication,stock}.test.ts`).
use crate::attempt::{self, Left, Managed, ROUNDS, Shop, Stop};
use crate::live_export::sha256;
use crate::offer::{self, Change, Offer, Price, Refusal};
use crate::stock::{self, Ledger, RECHECK, UNEXPLAINED_FOR, Unexplained, to_show, weigh};
use chase_sets_channels_ebay::Answered;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

const PROVIDER: &str = include_str!("../../../../ebay-publication/api/provider.ts");
const ATTEMPTS: &str = include_str!("../../../../ebay-publication/api/runtime.ts");
const STOCK: &str = include_str!("../../../../ebay-publication/domain/stock.ts");

/// `text` occurs once in `source`.
fn pinned(source: &str, pins: &[&str]) {
    for text in pins {
        assert_eq!(source.matches(text).count(), 1, "{text}");
    }
}

/// What a future gives that never has to wait.
fn at_once<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("nothing here waits"),
    }
}

#[derive(Clone)]
enum Failure {
    Unreachable,
    Says(u16, Value),
}

/// `fakeEbay`, and the seller's stock beside it.
struct Fake {
    offer: RefCell<Value>,
    read: RefCell<Option<Failure>>,
    change: RefCell<Option<Failure>>,
    end: RefCell<Option<Failure>>,
    selling: Cell<usize>,
    calls: Cell<usize>,
    changes: RefCell<Vec<Value>>,
    weighed: RefCell<Vec<Option<i64>>>,
    publishable: i64,
    /// None for stock that could not be read.
    left: Cell<Option<Left>>,
    /// Units no order explains: a number, or all that eBay counts.
    unread: Cell<Option<i64>>,
}

fn fake() -> Fake {
    Fake {
        offer: RefCell::new(json!({
            "offerId": "900", "sku": "test", "status": "PUBLISHED", "format": "FIXED_PRICE",
            "marketplaceId": "EBAY_US", "availableQuantity": 2,
            "pricingSummary": {"price": {"currency": "USD", "value": "15.00"}},
            "listing": {"listingId": "123", "listingStatus": "ACTIVE", "soldQuantity": 0},
        })),
        read: RefCell::default(),
        change: RefCell::default(),
        end: RefCell::default(),
        selling: Cell::default(),
        calls: Cell::default(),
        changes: RefCell::default(),
        weighed: RefCell::default(),
        publishable: 10,
        left: Cell::new(Some(Left::Gone)),
        unread: Cell::new(Some(0)),
    }
}

impl Fake {
    fn set(&self, at: &str, value: Value) {
        *self.offer.borrow_mut().pointer_mut(at).unwrap() = value;
    }

    fn number(&self, at: &str) -> i64 {
        self.offer.borrow().pointer(at).unwrap().as_i64().unwrap()
    }

    /// A buyer takes one: eBay lowers its own quantity at once.
    fn sell(&self) {
        let (left, sold) = (self.quantity() - 1, self.sold() + 1);
        self.set("/availableQuantity", left.into());
        self.set("/listing/soldQuantity", sold.into());
    }

    fn quantity(&self) -> i64 {
        self.number("/availableQuantity")
    }

    fn sold(&self) -> i64 {
        self.number("/listing/soldQuantity")
    }

    fn answer(
        &self,
        failure: &RefCell<Option<Failure>>,
        success: impl FnOnce() -> Value,
    ) -> Result<Value, Stop> {
        self.calls.set(self.calls.get() + 1);
        let answered = match failure.borrow().clone() {
            None => Some(Answered::read(200, success())),
            Some(Failure::Unreachable) => None,
            Some(Failure::Says(status, body)) => Some(Answered::read(status, body)),
        };
        Ok(offer::said(answered)?)
    }

    fn update(&self, quantity: i64, minor: i64) -> Result<(), Stop> {
        at_once(attempt::update(self, &managed(), &usd(minor), quantity))
    }

    fn delist(&self) -> Result<(), Stop> {
        at_once(attempt::delist(self, &managed()))
    }
}

impl Shop for Fake {
    async fn read(&self) -> Result<Offer, Stop> {
        let said = self.answer(&self.read, || self.offer.borrow().clone())?;
        Ok(Offer::read(&said))
    }

    async fn change(&self, sku: &str, change: &Change) -> Result<(), Stop> {
        let body: Value = serde_json::from_str(&change.body(sku, "900")).unwrap();
        self.changes.borrow_mut().push(body.clone());
        let said = self.answer(&self.change, || {
            if let Some(left) = self.selling.get().checked_sub(1) {
                self.selling.set(left);
                self.sell();
            }
            let asked = &body["requests"][0]["offers"][0];
            if let Some(quantity) = asked.get("availableQuantity") {
                self.set("/availableQuantity", quantity.clone());
            }
            if let Some(price) = asked.pointer("/price/value") {
                self.set("/pricingSummary/price/value", price.clone());
            }
            json!({"responses": [{"statusCode": 200, "offerId": "900", "sku": sku}]})
        })?;
        Ok(offer::changed(&said)?)
    }

    async fn end(&self) -> Result<(), Stop> {
        let said = self.answer(&self.end, || {
            self.set("/status", "UNPUBLISHED".into());
            self.set("/listing/listingStatus", "ENDED".into());
            json!({"listingId": "123"})
        })?;
        Ok(offer::ended(&said)?)
    }

    async fn left(&self) -> Result<Left, Stop> {
        self.left.get().ok_or(Refusal::Unavailable.into())
    }

    async fn quantity(&self, offer: &Offer, wanted: i64) -> Result<i64, Stop> {
        self.weighed.borrow_mut().push(offer.sold);
        let unread = self.unread.get().or(offer.sold).unwrap();
        let wanted = wanted.min(self.publishable);
        Ok(to_show(wanted, offer.available, unread, true))
    }
}

fn managed() -> Managed {
    Managed {
        connection: "connection".into(),
        account: "account".into(),
        listing: "listing".into(),
        external_listing: "123".into(),
        external_offer: "900".into(),
        variation: sha256("test"),
    }
}

fn usd(minor: i64) -> Price {
    Price {
        minor,
        currency: "USD".into(),
    }
}

fn rejected(refusal: Refusal) -> Result<(), Stop> {
    Err(Stop::Refused(refusal))
}

#[test]
fn the_attempts_are_the_incumbent_text() {
    assert_eq!(ROUNDS, 3);
    pinned(
        ATTEMPTS,
        &[
            "const maximumRounds = 3;\n",
            "      if (!listing) throw new EbayPublicationRefusal(\"not-found\");\n",
            "            publishListing: async () => ({ kind: \"rejected\", code: \"validation\" }),\n",
            "                  if (!offer.live) throw new EbayPublicationRefusal(\"not-found\");\n                  assertSameListing(listing, offer);\n                  const quantity = await quantityFor(listing, offer, input.quantity);\n",
            "                  if (samePrice && sameQuantity) return;\n",
            "                    { ...(sameQuantity ? {} : { quantity }), ...(samePrice ? {} : { price: input.price }) },\n                  );\n                  if (sameQuantity) return;\n",
            "                  if (seen.sold === offer.sold) return;\n                }\n                throw new EbayPublicationRefusal(\"provider-unavailable\");\n",
            "                if (!offer?.live) return;\n                assertSameListing(listing, offer);\n                if (offer.available === 0) return;\n",
            "                  if (!(error instanceof EbayPublicationRefusal && error.code === \"validation\")) throw error;\n",
            "                  const stock = await readEbayListingStock(deps.db, listing);\n                  if (stock === \"unknown\") throw new EbayPublicationRefusal(\"provider-unavailable\");\n                  if (stock === \"in-stock\") throw error;\n                  await endEbayOffer(transport, grant, listing.externalOfferId).catch(gone);\n",
            "      offer.listingId !== listing.externalListingId ||\n      offer.sku === null ||\n      createHash(\"sha256\").update(offer.sku).digest(\"hex\") !== listing.variation ||\n      !offer.managedKind ||\n      offer.onHold\n",
            "    const sales = await recordEbaySoldCount(deps.db, listing, offer.sold);\n    if (!sales) throw new EbayPublicationRefusal(\"not-found\");\n    const stock = await deps.listingComposition.resolveChannelPublishableQuantity(listing);\n    if (stock.kind !== \"resolved\") throw new EbayPublicationRefusal(\"provider-unavailable\");\n",
            "      wanted: Math.min(wanted, stock.publishableQuantity),\n",
        ],
    );
}

#[test]
fn the_calls_are_the_incumbent_text() {
    pinned(
        PROVIDER,
        &[
            "const offerMissing = 25713;\nconst systemError = 25001;\n",
            "  if (status === 429) return \"rate-limited\";\n",
            "  if (status === 401 || status === 408 || status >= 500 || ids.includes(systemError)) return \"provider-unavailable\";\n  if (status === 403) return \"authorization\";\n  if (status === 404 || ids.includes(offerMissing)) return \"not-found\";\n  return \"validation\";\n",
            "/^(\\d{1,12})(?:\\.(\\d{1,2}))?$/u",
            "  value: (price.amountMinor / 100).toFixed(2),\n",
            "      offer.status === \"PUBLISHED\" && (listing.listingStatus === \"ACTIVE\" || listing.listingStatus === \"OUT_OF_STOCK\"),\n    onHold: listing.listingOnHold === true,\n    managedKind: offer.marketplaceId === \"EBAY_US\" && offer.format === \"FIXED_PRICE\",\n    available: count(offer.availableQuantity),\n    sold: count(listing.soldQuantity),\n    price: usdCents(record(offer.pricingSummary).price),\n",
            "        ...(quantity === undefined ? {} : { sku: offer.sku, shipToLocationAvailability: { quantity } }),\n        offers: [\n          {\n            offerId: offer.offerId,\n            ...(quantity === undefined ? {} : { availableQuantity: quantity }),\n            ...(price ? { price: ebayMoney(price) } : {}),\n",
            "    throw new EbayPublicationRefusal(answer.errors ? refusal(400, answer.errors) : \"provider-unavailable\");\n  const refused = parts.find(({ statusCode }) => statusCode !== 200 && statusCode !== 204);\n",
            "  if (!text(answer.listingId)) throw new EbayPublicationRefusal(\"provider-unavailable\");\n",
        ],
    );
}

#[test]
fn the_stock_rules_are_the_incumbent_text() {
    pinned(
        STOCK,
        &[
            "  unexplainedForMs: 7 * day,\n",
            "  recheckMs: day / 4,\n",
            "  if (sold === null && base + counted > 0) return { ledger, unread: open, known: false };\n  let quantity = Math.max(0, (sold ?? 0) - base - counted - open);\n",
            "        quantity: Math.min(quantity, ledger.unexplained?.quantity ?? quantity),\n        since: ledger.unexplained?.since ?? now,\n",
            "    base += unexplained.quantity;\n    quantity -= unexplained.quantity;\n    unexplained = quantity ? { quantity, since: now } : null;\n",
            "  return { ledger: { ...ledger, base, unexplained }, unread: open + quantity, known: true };\n",
            "  if (input.available === null) return quantity;\n  if (!input.known && quantity > input.available) return input.available;\n  return quantity || Math.min(input.available, 1);\n",
        ],
    );
    assert_eq!((UNEXPLAINED_FOR, RECHECK), (604_800_000, 21_600_000));
}

/// The bytes too: eBay is sent what the incumbent sends.
#[test]
fn only_what_differs_is_sent() {
    let ebay = fake();
    assert_eq!(ebay.update(2, 1500), Ok(()));
    assert!(ebay.changes.borrow().is_empty());
    assert_eq!(ebay.update(2, 1234), Ok(()));
    assert_eq!(ebay.update(5, 1234), Ok(()));
    assert_eq!(
        *ebay.changes.borrow(),
        [
            json!({"requests": [{"offers": [{"offerId": "900", "price": {"currency": "USD", "value": "12.34"}}]}]}),
            json!({"requests": [{"sku": "test", "shipToLocationAvailability": {"quantity": 5},
                "offers": [{"offerId": "900", "availableQuantity": 5}]}]}),
        ]
    );
    let both = Change {
        quantity: Some(3),
        price: Some(usd(5)),
    };
    assert_eq!(
        both.body("a\"b", "900"),
        r#"{"requests":[{"sku":"a\"b","shipToLocationAvailability":{"quantity":3},"offers":[{"offerId":"900","availableQuantity":3,"price":{"currency":"USD","value":"0.05"}}]}]}"#
    );
    assert_eq!(offer::path("9/0 0"), "/sell/inventory/v1/offer/9%2F0%200");
    assert_eq!(
        offer::end_path("900"),
        "/sell/inventory/v1/offer/900/withdraw"
    );
}

#[test]
fn a_unit_sold_or_gone_is_never_offered() {
    let mut ebay = fake();
    ebay.publishable = 4;
    ebay.set("/availableQuantity", 3.into());
    ebay.sell();
    ebay.unread.set(Some(1));
    // Asked for when five were in stock. One has sold elsewhere since, one on eBay.
    assert_eq!(ebay.update(5, 1500), Ok(()));
    assert_eq!(ebay.quantity(), 3);
    assert_eq!(*ebay.weighed.borrow(), [Some(1)]);
}

#[test]
fn a_unit_that_sold_during_the_change_is_taken_back() {
    let ebay = fake();
    ebay.unread.set(None);
    ebay.selling.set(1);
    assert_eq!(ebay.update(5, 1500), Ok(()));
    assert_eq!((ebay.quantity(), ebay.sold()), (4, 1));
    assert_eq!(ebay.changes.borrow().len(), 2);
    ebay.selling.set(9);
    assert_eq!(ebay.update(9, 1500), rejected(Refusal::Unavailable));
    ebay.selling.set(0);
    assert_eq!(ebay.update(9, 1500), Ok(()));
    assert_eq!((ebay.quantity(), ebay.sold()), (5, 4));
}

#[test]
fn an_attempt_that_did_not_finish_can_be_repeated() {
    let ebay = fake();
    *ebay.change.borrow_mut() = Some(Failure::Unreachable);
    assert_eq!(ebay.update(4, 1500), rejected(Refusal::Unavailable));
    *ebay.change.borrow_mut() = None;
    assert_eq!(ebay.update(4, 1500), Ok(()));
    assert_eq!(ebay.update(4, 1500), Ok(()));
    assert_eq!(ebay.changes.borrow().len(), 2);
    assert_eq!(ebay.quantity(), 4);
}

#[test]
fn a_refusal_reads_as_the_incumbent_reads_it() {
    let error = |id: i64| json!({"errors": [{"errorId": id}]});
    for (status, body, code) in [
        (429, json!({}), "rate-limited"),
        (500, json!({}), "provider-unavailable"),
        (401, json!({}), "provider-unavailable"),
        (408, json!({}), "provider-unavailable"),
        (403, json!({}), "authorization"),
        (404, json!({}), "not-found"),
        (400, error(25713), "not-found"),
        (400, error(25001), "provider-unavailable"),
        (400, error(25002), "validation"),
    ] {
        let ebay = fake();
        *ebay.read.borrow_mut() = Some(Failure::Says(status, body.clone()));
        let refused = |answer| match answer {
            Err(Stop::Refused(refusal)) => refusal.code(),
            other => panic!("{other:?}"),
        };
        assert_eq!(refused(ebay.update(4, 1500)), code);
        *ebay.read.borrow_mut() = None;
        *ebay.change.borrow_mut() = Some(Failure::Says(status, body));
        assert_eq!(refused(ebay.update(4, 1500)), code);
        assert_eq!(ebay.quantity(), 2);
    }
}

#[test]
fn a_refused_part_inside_a_success_is_a_refusal() {
    let ebay = fake();
    for (status, body, refusal) in [
        (
            207,
            json!({"responses": [{"statusCode": 400, "errors": [{"errorId": 25002}]}]}),
            Refusal::Validation,
        ),
        (
            207,
            json!({"responses": [{"statusCode": 204}, {"statusCode": 429}]}),
            Refusal::RateLimited,
        ),
        // A part that names no status is not known to be made.
        (207, json!({"responses": [{}]}), Refusal::Validation),
        (
            207,
            json!({"errors": [{"errorId": 25002}]}),
            Refusal::Validation,
        ),
        (200, json!({}), Refusal::Unavailable),
        (200, json!({"responses": []}), Refusal::Unavailable),
        (200, json!([1]), Refusal::Unavailable),
    ] {
        *ebay.change.borrow_mut() = Some(Failure::Says(status, body));
        assert_eq!(ebay.update(4, 1500), rejected(refusal));
    }
}

#[test]
fn a_listing_that_is_not_the_sellers_is_left_alone() {
    for (at, value) in [
        ("/listing/listingId", json!("124")),
        ("/sku", json!("other")),
        ("/sku", json!("")),
        ("/format", json!("AUCTION")),
        ("/marketplaceId", json!("EBAY_GB")),
        (
            "/listing",
            json!({"listingId": "123", "listingStatus": "ACTIVE", "listingOnHold": true}),
        ),
    ] {
        let ebay = fake();
        ebay.set(at, value);
        assert_eq!(ebay.update(4, 1500), rejected(Refusal::Conflict), "{at}");
        assert_eq!(ebay.delist(), rejected(Refusal::Conflict), "{at}");
        ebay.set("/availableQuantity", 0.into());
        assert_eq!(ebay.delist(), rejected(Refusal::Conflict), "{at}");
        assert!(ebay.changes.borrow().is_empty());
    }
    let ended = fake();
    ended.set("/listing/listingStatus", "ENDED".into());
    assert_eq!(ended.update(4, 1500), rejected(Refusal::NotFound));
    assert_eq!(ended.delist(), Ok(()));
}

#[test]
fn a_listing_goes_to_zero_and_comes_back() {
    let ebay = fake();
    assert_eq!(ebay.delist(), Ok(()));
    assert_eq!(ebay.quantity(), 0);
    assert_eq!(ebay.offer.borrow()["status"], "PUBLISHED");
    assert_eq!(ebay.delist(), Ok(()));
    assert_eq!(ebay.changes.borrow().len(), 1);
    ebay.set("/listing/listingStatus", "OUT_OF_STOCK".into());
    assert_eq!(ebay.update(3, 1500), Ok(()));
    assert_eq!(ebay.quantity(), 3);
}

#[test]
fn a_listing_that_cannot_stay_at_zero_stays_up_while_there_is_stock() {
    let ebay = fake();
    let refused = Failure::Says(400, json!({"errors": [{"errorId": 25002}]}));
    *ebay.change.borrow_mut() = Some(refused);
    for (left, refusal) in [
        (Some(Left::InStock), Refusal::Validation),
        // Soon again, because it may be sold out.
        (Some(Left::Unknown), Refusal::Unavailable),
        (None, Refusal::Unavailable),
    ] {
        ebay.left.set(left);
        assert_eq!(ebay.delist(), rejected(refusal), "{left:?}");
    }
    assert_eq!(ebay.offer.borrow()["status"], "PUBLISHED");
    assert_eq!(ebay.quantity(), 2);
    // A reading and a change each time, and nothing was ended.
    assert_eq!(ebay.calls.get(), 6);
    // Its stock is asked for only once eBay refused the change.
    *ebay.change.borrow_mut() = None;
    assert_eq!(ebay.delist(), Ok(()));
    assert_eq!(ebay.quantity(), 0);
    assert_eq!(ebay.offer.borrow()["status"], "PUBLISHED");
}

#[test]
fn a_sold_out_listing_that_cannot_stay_at_zero_is_ended() {
    let ebay = fake();
    let refused = Failure::Says(400, json!({"errors": [{"errorId": 25002}]}));
    *ebay.change.borrow_mut() = Some(refused);
    let unended = Failure::Says(200, json!({"warnings": [{"errorId": 25402}]}));
    *ebay.end.borrow_mut() = Some(unended);
    assert_eq!(ebay.delist(), rejected(Refusal::Unavailable));
    // One that went in the meantime is off sale too.
    *ebay.end.borrow_mut() = Some(Failure::Says(404, json!({})));
    assert_eq!(ebay.delist(), Ok(()));
    *ebay.end.borrow_mut() = None;
    assert_eq!(ebay.delist(), Ok(()));
    assert_eq!(ebay.offer.borrow()["status"], "UNPUBLISHED");
    assert_eq!(ebay.delist(), Ok(()));
    *ebay.read.borrow_mut() = Some(Failure::Says(404, json!({})));
    assert_eq!(ebay.delist(), Ok(()));
    let busy = fake();
    *busy.change.borrow_mut() = Some(Failure::Says(503, json!({})));
    assert_eq!(busy.delist(), rejected(Refusal::Unavailable));
    assert_eq!(busy.quantity(), 2);
    assert_eq!(busy.calls.get(), 2);
}

#[test]
fn an_offer_reads_as_the_incumbent_reads_it() {
    let priced = |price: Value| Offer::read(&json!({"pricingSummary": {"price": price}})).price;
    let dollars = |value: Value| priced(json!({"currency": "USD", "value": value}));
    for (value, minor) in [
        ("15", 1500),
        ("15.5", 1550),
        ("0.05", 5),
        ("999999999999.99", 99_999_999_999_999),
    ] {
        assert_eq!(dollars(value.into()), Some(usd(minor)), "{value}");
    }
    for value in [
        json!(""),
        json!("."),
        json!("15."),
        json!(".5"),
        json!("15.005"),
        json!("+15"),
        json!("-1"),
        json!("1e3"),
        json!("1234567890123"),
        json!("\u{0661}"),
        json!(15),
    ] {
        assert_eq!(dollars(value.clone()), None, "{value}");
    }
    assert_eq!(priced(json!({"currency": "GBP", "value": "15.00"})), None);
    let odd = Offer::read(&json!({"availableQuantity": -1, "listing": {"soldQuantity": "3"}}));
    assert_eq!((odd.available, odd.sold, odd.sku), (None, None, None));
    let whole = Offer::read(&json!({"availableQuantity": 2.0, "listing": {"soldQuantity": 3.5}}));
    assert_eq!((whole.available, whole.sold), (Some(2), None));
}

const NOW: i64 = 1_787_400_000_000;

fn ledger(base: i64, counted: i64, open: i64, unexplained: Option<(i64, i64)>) -> Ledger {
    Ledger {
        base,
        counted,
        open,
        unexplained: unexplained.map(|(quantity, since)| Unexplained { quantity, since }),
    }
}

fn weighed(before: Ledger, sold: Option<i64>) -> (i64, bool, i64, Option<(i64, i64)>) {
    let stock::Weighed {
        ledger,
        unread,
        known,
    } = weigh(before, sold, NOW);
    assert_eq!((ledger.counted, ledger.open), (before.counted, before.open));
    let unexplained = ledger.unexplained;
    (
        unread,
        known,
        ledger.base,
        unexplained.map(|sales| (sales.quantity, sales.since)),
    )
}

#[test]
fn units_ebay_sold_are_held_back_once() {
    assert_eq!(weighed(ledger(4, 0, 0, None), Some(4)), (0, true, 4, None));
    assert_eq!(
        weighed(ledger(4, 0, 0, None), Some(6)),
        (2, true, 4, Some((2, NOW)))
    );
    // The orders arrive: first still open, then taken out of stock.
    assert_eq!(weighed(ledger(4, 0, 2, None), Some(6)), (2, true, 4, None));
    assert_eq!(weighed(ledger(4, 2, 0, None), Some(6)), (0, true, 4, None));
    assert_eq!(weighed(ledger(4, 0, 1, None), Some(4)), (1, true, 4, None));
}

#[test]
fn an_order_that_never_comes_is_not_waited_for() {
    let since = NOW - UNEXPLAINED_FOR;
    assert_eq!(
        weighed(ledger(0, 0, 0, Some((1, since + 1))), Some(1)),
        (1, true, 0, Some((1, since + 1)))
    );
    assert_eq!(
        weighed(ledger(0, 0, 0, Some((1, since))), Some(1)),
        (0, true, 1, None)
    );
    // One that turned up since then gets the same time of its own.
    assert_eq!(
        weighed(ledger(0, 0, 0, Some((1, since))), Some(3)),
        (2, true, 1, Some((2, NOW)))
    );
    // One of two was explained since.
    assert_eq!(
        weighed(ledger(0, 1, 0, Some((2, since + 1))), Some(2)),
        (1, true, 0, Some((1, since + 1)))
    );
}

#[test]
fn a_count_ebay_no_longer_gives_is_not_trusted() {
    assert_eq!(weighed(ledger(1, 0, 1, None), None), (1, false, 1, None));
    assert_eq!(weighed(ledger(0, 0, 0, None), None), (0, true, 0, None));
    // What was waited for is kept, not started over.
    assert_eq!(
        weighed(ledger(1, 0, 0, Some((1, 5))), None),
        (0, false, 1, Some((1, 5)))
    );
}

#[test]
fn ebay_shows_what_is_left() {
    assert_eq!(to_show(5, Some(2), 0, true), 5);
    assert_eq!(to_show(5, Some(3), 2, true), 3);
    // Taking it off sale is the delist's that follows, and a sold-out one stays so.
    assert_eq!(to_show(1, Some(1), 1, true), 1);
    assert_eq!(to_show(1, Some(0), 1, true), 0);
    assert_eq!(to_show(2, Some(5), 3, true), 1);
    // One whose sales are not known is only ever lowered.
    assert_eq!(to_show(5, Some(2), 0, false), 2);
    assert_eq!(to_show(1, Some(2), 0, false), 1);
}

#[test]
fn an_unreadable_quantity_is_never_none() {
    for odd in [Value::Null, json!("2"), json!(-1)] {
        let ebay = fake();
        ebay.set("/availableQuantity", odd.clone());
        assert_eq!(ebay.delist(), Ok(()));
        assert_eq!((ebay.quantity(), ebay.changes.borrow().len()), (0, 1));
        let mut none = fake();
        none.publishable = 0;
        none.set("/availableQuantity", odd.clone());
        assert_eq!(none.update(3, 1500), Ok(()));
        assert_eq!(none.quantity(), 0);
        let some = fake();
        some.set("/availableQuantity", odd);
        assert_eq!(some.update(4, 1500), Ok(()));
        assert_eq!(some.quantity(), 4);
    }
    assert_eq!(to_show(2, None, 0, false), 2);
}
