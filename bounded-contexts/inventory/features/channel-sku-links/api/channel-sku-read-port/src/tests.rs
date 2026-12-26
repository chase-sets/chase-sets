use super::*;

const RUNTIME: &str = include_str!("../../runtime.ts");
const STORE: &str = include_str!("../../../read-model/store.ts");
const NAMES: &str = include_str!(
    "../../../../../../../contracts/tcgplayer-market-observations/option-vocabulary.ts"
);

fn listed(fields: [&str; 5]) -> Listed {
    Listed::new("7", fields).unwrap()
}

/// The digests are of the text the incumbent's own function reads.
#[test]
fn what_an_export_says_of_a_sku_is_digested_as_the_incumbent_does() {
    let plain = listed(["Magic", "Alpha", "Black Lotus", "232", "Near Mint"]);
    let odd = listed([
        " Pokemon ",
        "Base \"Set\"",
        "Pok\u{e9}mon \u{2028}\u{7} \u{1f600}",
        "",
        "\u{feff}Near Mint Holofoil\u{a0}",
    ]);
    assert_eq!(
        plain.digest(),
        "34412e46e9fc07c8a0c11fff18e5ca6b9f2ad5ae3110befe375ba733b5a6b661"
    );
    assert_eq!(
        odd.digest(),
        "21a94734d9f7e6db667124e378668fba94cffd346bec694b97f20d6d7aa3d937"
    );
    assert_eq!(
        plain.row(),
        json!({
            "sku_id": "7", "evidence_digest": plain.digest(),
            "listing": {
                "productLine": "Magic", "setName": "Alpha", "productName": "Black Lotus",
                "number": "232", "condition": "Near Mint",
            },
        })
    );
    assert_eq!(odd.row()["listing"]["condition"], "Near Mint Holofoil");
}

#[test]
fn a_sku_and_its_fields_are_refused_as_the_incumbent_refuses_them() {
    for sku in ["1", "9999999999999999"] {
        assert!(is_sku(sku), "{sku}");
    }
    for sku in ["", "0", "01", "10000000000000000", "1a", " 1", "\u{661}"] {
        assert!(!is_sku(sku), "{sku:?}");
        assert_eq!(Listed::new(sku, [""; 5]), None);
    }
    // 256 UTF-16 units, of which each of these characters takes two.
    let most = "\u{1f600}".repeat(128);
    assert!(Listed::new("1", ["", "", &most, "", ""]).is_some());
    let more = format!("{most} ");
    assert_eq!(Listed::new("1", ["", "", &more, "", ""]), None);
}

#[test]
fn skus_are_locked_as_numbers() {
    let mut skus = ["10", "9", "200", "11"];
    skus.sort_unstable_by_key(|sku| order(sku));
    assert_eq!(skus, ["9", "10", "11", "200"]);
}

#[test]
fn a_foil_is_known_by_every_name_for_it() {
    for name in ["Foil", "Holofoil", " cold-foil ", "FOIL", "FO\u{130}L"] {
        assert!(foil(name), "{name}");
    }
    for name in [
        "",
        "Reverse Holofoil",
        "Normal",
        "Etched Foil",
        "Parallel Foil",
    ] {
        assert!(!foil(name), "{name}");
    }
    assert_eq!(foil_key("14240"), "product:14240:foil");
    let key = "optionKey: \"foil\", providerValues: [";
    let named = NAMES.split(key).skip(1).flat_map(|rest| {
        let names = rest.split_once(']').unwrap().0;
        names.split(", ").map(|name| name.trim_matches('"'))
    });
    let named: std::collections::BTreeSet<_> = named.collect();
    assert_eq!(Vec::from_iter(named), ["Cold Foil", "Foil", "Holofoil"]);
    assert!(NAMES.contains("return `product:${productId}:foil`;"));
}

/// Every statement is the incumbent's, but for the casts a typed binding needs.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::*;
    let plain = |sql: &str| {
        let words: Vec<&str> = sql.split_whitespace().collect();
        words.join(" ").replace("::text::jsonb", "::jsonb")
    };
    let store = plain(STORE);
    for sql in [MARK, FENCES, LOCK, OPEN, HELD, ADDED, REOPEN, DECIDED] {
        assert!(store.contains(&plain(sql)), "{sql}");
    }
}

/// The decisions this crate translates. A changed one is read again before its
/// pin is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let between = |text: &'static str, from: &str, to: &str| {
        let after = text.split_once(from).unwrap().1;
        after.split_once(to).unwrap().0
    };
    let sha256 = |text: &str| {
        let digest = Sha256::digest(text.replace("\r\n", "\n"));
        let digest = digest.iter().map(|byte| format!("{byte:02x}"));
        digest.collect::<String>()
    };
    for (name, text, pin) in [
        (
            "channelSkuEvidenceDigest",
            between(
                RUNTIME,
                "function listingValue(",
                "export function channelSkuRetryDelaySeconds(",
            ),
            "d4b5e2efdcb6c42fcb6c0a9ef0c9461a1e83c49a50af7aaf7546c0228897768f",
        ),
        (
            "noteListedSkus",
            between(RUNTIME, "async noteListedSkus(", "/** Due matching work"),
            "3b1822b448c5b7aa28143e5943cde286eecbebd35eb5f1941281216608e3b183",
        ),
        (
            "openChannelSkuLinks",
            between(STORE, "export async function openChannelSkuLinks(", "\n}\n"),
            "f976864492ddd722b0d0af2d55714f0c9ab42dc9b9afb20af883a4c542ae7ac0",
        ),
        (
            "lockChannelSkuFences",
            between(STORE, "async function lockChannelSkuFences(", "\n}\n"),
            "3bec32b6ed1f4857b159d203c201f48e2fa904010ea6476f7c803ac40540bc58",
        ),
        (
            "reopenFoilChannelSkuLinks",
            between(
                STORE,
                "export async function reopenFoilChannelSkuLinks(",
                "\n}\n",
            ),
            "8884d765b59399a2d12dbde9b86daf3fed0e9c53b1629cb7eaaaf4be51099ff2",
        ),
        (
            "readDecidedChannelSkuProducts",
            between(
                STORE,
                "export async function readDecidedChannelSkuProducts(",
                "\n}\n",
            ),
            "463964e30b887c3c07a7c42f7e9346412f8ef3cf8127894438b887f0c76fb951",
        ),
    ] {
        assert_eq!(sha256(text), pin, "{name}");
    }
    assert!(RUNTIME.contains("const SKU_ID = /^[1-9]\\d{0,15}$/;"));
    assert!(RUNTIME.contains("const MAX_LISTED = 100_000;\nconst OPEN_CHUNK = 5_000;"));
}
