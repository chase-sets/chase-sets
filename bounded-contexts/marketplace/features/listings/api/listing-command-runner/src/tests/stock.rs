//! Unlisted stock put on sale.
use super::*;
use crate::{attempt::listing_id, engine as commands, outside, stock};

const CAPACITY_TS: &str = include_str!("../../../../domain/inventory-listing-capacity.ts");
const ORIGINS_TS: &str =
    include_str!("../../../../../../../channels/features/ebay-card-origins/read-model/store.ts");
const ORIGINS_SCHEMA_TS: &str =
    include_str!("../../../../../../../channels/features/ebay-card-origins/read-model/schema.ts");
const ADDED_TS: &str =
    include_str!("../../../../../../../channels/features/ebay-orders/read-model/added-cards.ts");
const OUTSIDE_TS: &str =
    include_str!("../../../../../../support/request-support/outside-listing.ts");
const KEY: &str = "7fb5be4902528fa344960ffd70eb083b7cc858c6bdc05f1cb2854beb4a118066";
const LISTING: &str = "lst_2WPSGJ3C8RRCE6B7QQ2N1ASB5C";

/// The hashes and the id are those of the incumbent's formulas.
#[test]
fn an_attempt_at_unlisted_stock_has_a_listing_of_its_own() {
    let key = Key::hashed(&["unlisted-stock", "prc_1", "inv_1"]);
    assert_eq!(key.as_str(), KEY);
    assert_eq!(listing_id(SELLER, &key), LISTING);
    let asked = Stock {
        item: "inv_1".into(),
        amount: "20.00".into(),
        currency: "USD".into(),
    };
    let created = Attempt::stock(SELLER, &key, &asked).unwrap();
    let published = Attempt::publish(SELLER, &key, LISTING).unwrap();
    for (attempt, fingerprint, request) in [
        (
            created,
            "8877a9d2042e5b134c33563f83c9601f7f56cfe4f47270e2213bd82a16aa6682",
            "e1b90343074815d07c61291008432faa172e4239bcf524bbcc5a8283eca90af6",
        ),
        (
            published,
            "19e4f95bf8fff360b83f00354c474afe37a879e0498a52128c95f4f29340d691",
            "0b0f735840ef48e50c77caf9d300bfa59a1f0ae7c58f70d8e3f898c00591e13c",
        ),
    ] {
        assert_eq!(attempt.fingerprint, fingerprint);
        assert_eq!(attempt.request, request);
        assert_eq!(attempt.prefix(), format!("mla_{fingerprint}"));
    }
}

#[test]
fn only_what_is_said_of_the_item_refuses_it() {
    let of = |words: &str| Outcome::from(Decision::refused(words));
    for (words, code) in [
        (price::NOT_FOUND, "listing-not-found"),
        (create::NO_ITEM, "inventory-item-not-found"),
        (create::UNMEASURED, "shipping-measure-missing"),
        (commands::SOLD_OUT, "quantity-sold"),
        (outside::ELSEWHERE, "listed-elsewhere"),
        (commands::UNCERTIFIED, "certification-number-required"),
        (stock::INCOMPLETE, "photos-required"),
        (stock::FULL, "quantity-exceeds-stock"),
        (create::CONTROL, "certification-number-invalid"),
        (
            "PSA certification numbers must use 8 to 10 digits.",
            "certification-number-invalid",
        ),
        (price::CHANNEL_ONLY, "command-rejected"),
        (price::CURRENCY, "command-rejected"),
    ] {
        assert_eq!(of(words), Outcome::Refused(code), "{words}");
    }
    for words in [price::TERMS, price::BELOW_FEE] {
        assert_eq!(of(words), Outcome::Failed("sales-fee"), "{words}");
    }
    for words in [commands::UNPRICED, commands::UNMEASURED] {
        assert_eq!(of(words), Outcome::Failed("precondition"), "{words}");
    }
    let done = Decision::Succeeded {
        version: 2,
        no_op: false,
    };
    assert_eq!(Outcome::from(done), Outcome::Done);
    assert_eq!(Outcome::from(Decision::Conflict("".into())), stock::TAKEN);
    let undecided = Outcome::Failed("undecided");
    assert_eq!(Outcome::from(Decision::Unknown), undecided);
}

#[test]
fn a_listing_follows_its_stock_until_its_seller_caps_it() {
    let follows = |events: &[(&str, Value)]| stock::follows(&history(events));
    let says = |follows: bool| ("followsStock", json!(follows));
    let capped = |member: Value| ("quantity-cap-updated", member);
    let listed = created(&[says(true)]);
    assert!(!follows(&[created(&[])]));
    assert!(follows(std::slice::from_ref(&listed)));
    let more = capped(json!({ "quantityCap": 4 }));
    assert!(follows(&[listed.clone(), more.clone()]));
    let own = capped(json!({ "quantityCap": 4, "followsStock": false }));
    assert!(!follows(&[listed, own, more]));
}

#[test]
fn the_rules_of_unlisted_stock_are_the_incumbent_text() {
    pinned(&[
        (
            ATTEMPT_TS,
            "const ulidAlphabet",
            "function ownerStream(",
            0x45d5_281a_cd5e_ee0b,
        ),
        (
            RUNTIME_TS,
            "  async function everythingInStock(",
            "  async function raiseListingFollowingStock(",
            0x4c29_28e8_4381_302c,
        ),
        (
            RUNTIME_TS,
            "    createListingForUnlistedStock: async (",
            "\n    },\n",
            0x926d_64d5_2806_4c20,
        ),
        (
            CAPACITY_TS,
            "export function unofferedQuantity(",
            "\n}\n",
            0x5288_6db5_697a_33cd,
        ),
    ]);
}

/// The text between two others of a file.
fn between<'a>(text: &'a str, from: &str, to: &str) -> &'a str {
    let (_, rest) = text.split_once(from).unwrap();
    rest.split_once(to).unwrap().0
}

/// What keeps an item that was added from an eBay listing off sale is Channels' own statement.
#[test]
fn an_item_listed_elsewhere_is_found_by_the_incumbent_statement() {
    let [origins, schema, added] =
        [ORIGINS_TS, ORIGINS_SCHEMA_TS, ADDED_TS].map(|text| text.replace('\r', ""));
    let added = between(&added, "export const addedCardVariation = \"", "\";");
    let managed = between(&schema, "const managedSql = `", "`;");
    let managed = managed.replace("${addedCardVariation}", added);
    let settled = between(&origins, "const settledSql = `", "`;");
    let settled = settled.replace("${managedSql}", &managed);
    let asks = between(&origins, "export async function cardMayGoOnSale(", "\n}\n");
    let asked = between(asks, "db.query(\n    `", "`,\n    [accountId, itemId],");
    assert_eq!(asked.replace("${settledSql}", &settled), outside::LISTED);
    assert!(asks.ends_with("  return rows.length === 0;"));
    pinned(&[(
        OUTSIDE_TS,
        "export async function isListedElsewhere(",
        "\n}\n",
        0xcf35_4d32_6f63_c54b,
    )]);
}
