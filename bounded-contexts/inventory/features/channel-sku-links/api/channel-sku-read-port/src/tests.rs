use super::*;

const RUNTIME: &str = include_str!("../../runtime.ts");
const STORE: &str = include_str!("../../../read-model/store.ts");
const NAMES: &str = include_str!(
    "../../../../../../../contracts/tcgplayer-market-observations/option-vocabulary.ts"
);

fn listed(fields: [&str; 5]) -> Listed {
    Listed::new("7", fields, false).unwrap()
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
            "in_stock": false,
        })
    );
    // Stock is told beside the evidence and changes none of it.
    let stocked = Listed {
        in_stock: true,
        ..plain.clone()
    };
    assert_eq!(stocked.row()["in_stock"], true);
    assert_eq!(stocked.digest(), plain.digest());
    assert_eq!(odd.row()["listing"]["condition"], "Near Mint Holofoil");
}

#[test]
fn a_sku_and_its_fields_are_refused_as_the_incumbent_refuses_them() {
    for sku in ["1", "9999999999999999"] {
        assert!(is_sku(sku), "{sku}");
    }
    for sku in ["", "0", "01", "10000000000000000", "1a", " 1", "\u{661}"] {
        assert!(!is_sku(sku), "{sku:?}");
        assert_eq!(Listed::new(sku, [""; 5], true), None);
    }
    // 256 UTF-16 units, of which each of these characters takes two.
    let most = "\u{1f600}".repeat(128);
    assert!(Listed::new("1", ["", "", &most, "", ""], true).is_some());
    let more = format!("{most} ");
    assert_eq!(Listed::new("1", ["", "", &more, "", ""], true), None);
}

#[test]
fn skus_are_locked_as_numbers() {
    let mut skus = ["10", "9", "200", "11"];
    skus.sort_unstable_by_key(|sku| order(sku));
    assert_eq!(skus, ["9", "10", "11", "200"]);
}

/// The entries of one of the vocabulary's lists: its key, then its values.
fn entries(list: &str) -> Vec<Vec<&'static str>> {
    let after = NAMES
        .split_once(&format!("export const {list} = ["))
        .unwrap();
    let list = after.1.split_once("\n]").unwrap().0;
    let quoted = list
        .lines()
        .map(|line| line.split('"').skip(1).step_by(2).collect::<Vec<_>>());
    quoted.filter(|line| !line.is_empty()).collect()
}

/// Every plain name TCGplayer gives one of these option keys, in any product line.
fn named(keys: &[&str]) -> std::collections::BTreeSet<String> {
    let any = "export const tcgplayerAnyPrintingSynonyms: readonly TcgplayerOptionSynonym[] = Object.freeze([";
    let lists = NAMES
        .split_once(any)
        .unwrap()
        .1
        .split_once("]);")
        .unwrap()
        .0;
    let lists = lists
        .split(',')
        .filter_map(|list| list.trim().strip_prefix("..."));
    let meant = lists
        .flat_map(entries)
        .filter(|entry| keys.contains(&entry[0]));
    meant
        .flat_map(|entry| {
            entry[1..]
                .iter()
                .map(|name| plain(name))
                .collect::<Vec<_>>()
        })
        .collect()
}

#[test]
fn a_printing_is_known_by_every_name_for_it() {
    let own = |tables: &[Names]| {
        let row = |(of, names): &Names| {
            (
                of.to_string(),
                names.iter().map(|name| name.to_string()).collect(),
            )
        };
        tables
            .iter()
            .map(row)
            .collect::<Vec<(String, std::collections::BTreeSet<String>)>>()
    };
    let shared = entries("tcgplayerSharedPrintings");
    let shared = shared
        .iter()
        .map(|entry| (entry[0].to_owned(), named(&entry[1..])));
    assert_eq!(own(&SHARED), shared.collect::<Vec<_>>());
    let proven = entries("catalogCardVariantPrintings");
    let proven = proven
        .iter()
        .map(|entry| (plain(entry[0]), named(&entry[1..])));
    assert_eq!(own(&PROVEN), proven.collect::<Vec<_>>());

    assert!(NAMES.contains("return `product:${productId}:${printing}`;"));
    assert_eq!(keys("7", " cold-foil "), ["product:7:foil", "product:7"]);
    assert_eq!(keys("7", "FO\u{130}L"), ["product:7:foil", "product:7"]);
    assert_eq!(
        keys("7", "1st Edition Holofoil"),
        ["product:7:1st-edition", "product:7"]
    );
    for plain in ["", "Normal", "Unlimited", "Etched Foil", "Parallel Foil"] {
        assert_eq!(keys("7", plain), ["product:7"], "{plain}");
    }
    assert!(proves(Some("Standard Set Foil"), "Unlimited Holofoil"));
    assert!(proves(Some("Unlimited"), "Holofoil"));
    assert!(!proves(Some("Unlimited"), "1st Edition Holofoil"));
    assert!(proves(Some("shadowless - red cheeks"), "Unlimited"));
    assert!(proves(Some("1999-2000 Print"), "Unlimited Holofoil"));
    assert!(!proves(Some("Standard Set Foil"), "Unlimited"));
    assert!(NAMES.contains(r#"catalogSpecialPrintCardVariantPrefix = "Special Print - ";"#));
    let keys = NAMES
        .split_once("const specialPrintPrintingKeys = [")
        .unwrap();
    let keys = keys.1.split_once(']').unwrap().0;
    let keys: Vec<&str> = keys.split('"').skip(1).step_by(2).collect();
    let known: std::collections::BTreeSet<String> = named(&keys);
    let own = OF_SPECIAL_PRINTS.concat();
    assert_eq!(
        own.iter()
            .map(|name| (*name).to_owned())
            .collect::<std::collections::BTreeSet<_>>(),
        known
    );
    for printing in ["Normal", "Holofoil", "Reverse Holofoil", "Unlimited"] {
        assert!(
            proves(Some("Special Print - Snowflake Stamp"), printing),
            "{printing}"
        );
    }
    assert!(!proves(
        Some("Special Print - Snowflake Stamp"),
        "1st Edition"
    ));
    assert!(!proves(Some("Character"), "Holofoil"));
    assert!(!proves(None, "Normal"));
    assert!(!proves(Some("Standard Set"), ""));
}

/// Every statement is the incumbent's, but for the casts a typed binding needs.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::*;
    use chase_sets_inventory_channel_sku_rematch_runner::links::{ASKED_FORM, REOPEN_FORMS};
    let plain = |sql: &str| {
        let words: Vec<&str> = sql.split_whitespace().collect();
        let words = words.join(" ").replace("::text::jsonb", "::jsonb");
        words.replace("::text::timestamptz", "::timestamptz")
    };
    let store = plain(STORE);
    // When a printing is settled is said once there, for each statement that asks.
    let (_, settled) = store
        .split_once(
            "const settledPrintingSql = (link: string, selection: string, dimension: string) => `",
        )
        .unwrap();
    let (settled, _) = settled.split_once("`;").unwrap();
    let settled = settled
        .replace("${link}", "other")
        .replace("${selection}", "$3")
        .replace("${dimension}", "$2");
    let store = store.replace("${settledPrintingSql(\"other\", \"$3\", \"$2\")}", &settled);
    // So is which questions of form a statement has answered.
    let (_, asked) = store.split_once("const askedFormSql = \"").unwrap();
    let (asked, _) = asked.split_once("\";").unwrap();
    assert_eq!(asked, ASKED_FORM);
    let store = store.replace("${askedFormSql}", ASKED_FORM);
    let tries = format!("export const channelSkuTriesBeforeHeld = {TRIES};");
    assert!(include_str!("../../../domain/seller-copy.ts").contains(&tries));
    for sql in [
        MARK, FENCES, LOCK, OPEN, AHEAD, HELD, ADDED, REOPEN, ASKED, SETTLED, FORMS, DECIDED,
    ] {
        assert!(store.contains(&plain(sql)), "{sql}");
    }
    // Its time is bound as a text, here and in the API.
    let reopen = plain(REOPEN_FORMS);
    let reopen = reopen.replace("next_attempt_at = $3::timestamptz", "next_attempt_at = $3");
    assert!(store.contains(&reopen), "{reopen}");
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
            "2c8abb285e095179c1e098a187d436aa4c51cb83c5f8fd62a0f5ac3802180623",
        ),
        (
            "openChannelSkuLinks",
            between(STORE, "export async function openChannelSkuLinks(", "\n}\n"),
            "e074ed02209455c97b0008d10fd0e6ef2a88cf6d6888778928dce2ff287b2664",
        ),
        (
            "lockChannelSkuFences",
            between(STORE, "async function lockChannelSkuFences(", "\n}\n"),
            "3bec32b6ed1f4857b159d203c201f48e2fa904010ea6476f7c803ac40540bc58",
        ),
        (
            "reopenHeldOutChannelSkuPrintings",
            between(
                STORE,
                "export async function reopenHeldOutChannelSkuPrintings(",
                "\n}\n",
            ),
            "eb3e07b51740fbedac5474645bb0bf41793bf449b2464ed5498512fb2ac90fab",
        ),
        (
            "reopenSettledChannelSkuPrintingQuestions",
            between(
                STORE,
                "export async function reopenSettledChannelSkuPrintingQuestions(",
                "\n}\n",
            ),
            "950137c5b292290a54c0122ff88fda7c1e529abe977f95225815d546cbb6fe08",
        ),
        (
            "reopenRawChannelSkuForms",
            between(
                STORE,
                "export async function reopenRawChannelSkuForms(",
                "\n}\n",
            ),
            "ad5fd8e8b1b37fa9d4c27ffe48e8ad8979643bd2ecefa46937c44274ebe946f1",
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
