use super::*;

const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const QUERIES_TS: &str = include_str!("../../../../listings/read-model/queries.ts");

const SELLER: &str = "acc_seller";

fn unlisted() -> Unlisted {
    Unlisted {
        item: "inv_1".into(),
        product: Product {
            catalog_item_id: "cat_1".into(),
            product_id: "cat_1::".into(),
        },
        title: Some("Test Card".into()),
        subtitle: None,
        summary: Some("Condition: Near Mint".into()),
        graded: false,
        measured: true,
        quantity: 3,
    }
}

fn priced() -> Opening {
    Opening::Priced {
        amount: "4.99".into(),
        currency_code: "USD".into(),
        basis: "rules",
    }
}

fn unpriced(currency: Option<&str>, reason: &'static str) -> Opening {
    Opening::Unpriced {
        currency_code: currency.map(str::to_owned),
        reason,
    }
}

/// The hashes are those of the incumbent's formula.
#[test]
fn an_item_has_one_key_and_one_listing_in_a_pricing() {
    let own = key("prc_1", "inv_1");
    assert_eq!(
        own.as_str(),
        "7fb5be4902528fa344960ffd70eb083b7cc858c6bdc05f1cb2854beb4a118066"
    );
    assert_ne!(key("prc_2", "inv_1"), own);
    assert_ne!(key("prc_1", "inv_2"), own);
    let stock = unlisted().stock(SELLER, "prc_1");
    assert_eq!(stock.listing_id, "lst_2WPSGJ3C8RRCE6B7QQ2N1ASB5C");
    assert_eq!(stock.grading.as_deref(), Some("raw"));
    assert_eq!(stock.quantity, 3);
    let graded = Unlisted {
        graded: true,
        ..unlisted()
    };
    let stock = graded.stock(SELLER, "prc_1");
    assert_eq!(stock.grading.as_deref(), Some("graded"));
}

#[test]
fn a_row_says_what_an_item_opens_at_or_why_it_has_no_price() {
    let row = |own: &Unlisted, opening: &Opening| own.row(opening);
    assert_eq!(
        row(&unlisted(), &priced()),
        json!({
            "inventory_item_id": "inv_1", "item_title": "Test Card", "item_subtitle": null,
            "product_summary": "Condition: Near Mint", "quantity": 3, "price_amount": "4.99",
            "price_currency_code": "USD", "price_basis": "rules", "blocked": false, "reason": null,
        })
    );
    for (opening, currency) in [
        (unpriced(None, "no-market-price"), Value::Null),
        (unpriced(Some("EUR"), "rules-set-no-price"), json!("EUR")),
    ] {
        let Opening::Unpriced { reason, .. } = opening else {
            unreachable!()
        };
        let row = row(&unlisted(), &opening);
        assert_eq!(row["price_amount"], Value::Null);
        assert_eq!(row["price_basis"], Value::Null);
        assert_eq!(row["price_currency_code"], currency);
        assert_eq!(row["reason"], reason);
    }
    // What keeps it from being listed is said first, at any price.
    let unmeasured = Unlisted {
        measured: false,
        ..unlisted()
    };
    for opening in [priced(), unpriced(None, "no-market-price")] {
        let row = row(&unmeasured, &opening);
        assert_eq!(row["blocked"], true);
        assert_eq!(row["reason"], "shipping-measure-missing");
    }
    assert_eq!(row(&unmeasured, &priced())["price_amount"], "4.99");
}

#[test]
fn an_item_is_tried_again_until_it_has_failed_often_enough() {
    let of = |outcome, reason, attempts| Tried {
        outcome,
        reason,
        attempts,
    };
    let failed = Outcome::Failed("undecided");
    for before in 0..4 {
        assert_eq!(tried(&failed, before), of(None, None, before + 1));
    }
    let given_up = of(Some("not-listed"), Some("unexpected-error"), 5);
    assert_eq!(tried(&failed, 4), given_up);
    // A try that ends says so whenever it does, and is not counted.
    assert_eq!(tried(&Outcome::Done, 4), of(Some("listed"), None, 4));
    let refused = tried(&Outcome::Refused("photos-required"), 2);
    let not_listed = of(Some("not-listed"), Some("photos-required"), 2);
    assert_eq!(refused, not_listed);
}

/// The incumbent's text this port was written from. A change there changes what the job
/// does, so port it before moving its pin.
#[test]
fn the_job_is_the_incumbent_text() {
    let pins: [(&str, &str, &str, u64); 6] = [
        (
            RUNTIME_TS,
            "const PRICING_PAGE",
            "const PRICE_LIFETIME",
            0x6b7f_751b_14f1_bc6b,
        ),
        (
            RUNTIME_TS,
            "const readySql",
            "export function createUnlistedStockRuntime(",
            0x2117_ed2e_9863_1c3f,
        ),
        (
            RUNTIME_TS,
            "  async function run(): Promise<number> {",
            "  return { read, listReviewItems,",
            0xaa64_7035_7477_1686,
        ),
        (
            QUERIES_TS,
            "const activeSupplyHoldQuantityJoinSql",
            "\n\n",
            0xffc2_c024_82c8_0763,
        ),
        (
            QUERIES_TS,
            "const supplyProductColumnsSql",
            "\n\n",
            0x1928_1f3e_5143_603f,
        ),
        (
            QUERIES_TS,
            "const unlistedStockSql",
            "export async function hasSellerSupplyLocationNamed(",
            0x1a5c_65c5_2775_6dbd,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}: {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
