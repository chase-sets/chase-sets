use super::*;

const SHADOW: &str = include_str!("../../connector-shadow.ts");
const SNAPSHOT: &str = include_str!("../../safe-snapshot.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const ADAPTERS: &str = include_str!("../../../domain/import-source-adapters.ts");
const CSV: &str = include_str!("../../../domain/csv.ts");
const PROFILES: &str = include_str!("../../../domain/import-source-profiles.ts");
const EXPORT: &str =
    include_str!("../../../../../../../contracts/tcgplayer-market-observations/live-export.ts");

/// One export of these rows: a number, columns that differ from the usual, what is
/// to be added, and a price.
type Given<'a> = (i64, Vec<(&'a str, Option<&'a str>)>, i64, &'a str);

fn columns(changed: &[(&str, Option<&str>)]) -> Map<String, Value> {
    let mut columns = json!({
        "TCGplayer Id": "7", "Product Line": "Magic", "Set Name": "Alpha",
        "Product Name": "Black Lotus", "Title": "", "Number": "232", "Rarity": "R",
        "Condition": "Near Mint", "TCG Market Price": "9.99", "TCG Direct Low": "",
        "TCG Low Price With Shipping": "", "TCG Low Price": "9.50", "Total Quantity": "3",
        "Photo URL": "",
    });
    let columns = columns.as_object_mut().unwrap();
    for (name, text) in changed {
        match text {
            Some(text) => columns.insert((*name).to_owned(), (*text).into()),
            None => columns.remove(*name),
        };
    }
    columns.clone()
}

/// The staged header, its hash and the rows as they are stored.
fn staged(rows: &[Given<'_>], location: Option<&str>) -> Result<(String, Value), String> {
    let columns: Vec<_> = rows
        .iter()
        .map(|(_, changed, ..)| columns(changed))
        .collect();
    let listings: Vec<_> = rows.iter().zip(&columns).map(listing).collect();
    let export = Export {
        account: "acc_1",
        connection: "chc_1",
        snapshot: "cisn_1",
        sequence: 1,
        captured_at: "2026-12-01T10:00:00Z",
        content: &"ab".repeat(32),
        rows: &listings,
    };
    let staged = export.staged(location)?;
    let kept = listings.iter().enumerate().map(|(at, listing)| {
        let mut row = listing.row(staged.location.as_deref()).unwrap();
        row["rowIndex"] = at.into();
        row["proof"] = staged.tree.proof(at);
        row
    });
    Ok((staged.hash, kept.collect()))
}

fn listing<'a>(
    ((number, _, delta, price), columns): (&'a Given<'a>, &'a Map<String, Value>),
) -> Listing<'a> {
    Listing {
        number: *number,
        columns,
        delta: *delta,
        price,
    }
}

fn row<'a>(number: i64, name: &'a str, text: &'a str) -> Given<'a> {
    (number, vec![(name, Some(text))], 0, "1")
}

fn refusal(rows: &[Given<'_>]) -> Option<String> {
    staged(rows, None).err()
}

#[test]
fn an_export_always_names_the_same_batch_job_and_input() {
    let export = Export {
        account: "acc_1",
        connection: "chc_1",
        snapshot: "cisn_1",
        sequence: 1,
        captured_at: "",
        content: &"ab".repeat(32),
        rows: &[],
    };
    let identity = Identity {
        batch: "imb_9da2d5d63efd0a36aa4d32a4".into(),
        job: "job_708f66c4b17fd6eb77f1f032".into(),
        input: "job_input_92e668dd8273b97b3e34d7da".into(),
        fingerprint: "aa8836912415b0ef766e7fe0723903ffdbc3b653b0d99355f4f2547598f8e85d".into(),
    };
    assert_eq!(export.identity(), identity);
}

/// The hashes are of what the incumbent's own functions stage for the same rows.
#[test]
fn an_export_is_staged_as_the_incumbent_stages_it() {
    let three = vec![
        (2, vec![], 0, "12.5"),
        (
            4,
            vec![
                ("TCGplayer Id", Some("C-12")),
                ("Product Name", Some("")),
                ("Title", Some(" My lot ")),
            ],
            -3,
            "x",
        ),
        (
            5,
            vec![
                ("TCGplayer Id", Some(" 8 ")),
                ("Set Name", None),
                ("Product Name", None),
                ("Condition", Some("")),
                ("Total Quantity", Some("-0")),
            ],
            -2,
            "",
        ),
    ];
    let numbers = [2, 3, 5, 8, 13].map(|n| {
        let name = format!("Pok\u{e9}mon \u{1f600} \"{n}\"");
        (n, n.to_string(), name, format!("{n}.10"))
    });
    let five = numbers.iter().map(|(n, id, name, price)| {
        let changed = vec![
            ("TCGplayer Id", Some(id.as_str())),
            ("Product Name", Some(name.as_str())),
        ];
        (*n, changed, *n, price.as_str())
    });
    let bare = [
        "Product Line",
        "Set Name",
        "Product Name",
        "Title",
        "Number",
        "Rarity",
        "Condition",
        "TCG Market Price",
        "TCG Direct Low",
        "TCG Low Price With Shipping",
        "TCG Low Price",
        "Photo URL",
    ];
    let bare = vec![(2, bare.map(|name| (name, None)).to_vec(), 0, " 0 ")];
    for (rows, location, hash, kept) in [
        (
            vec![(2, vec![], 0, "12.5")],
            Some("loc_1"),
            "0a597413535bd4267b2c1826f891fa64b7f83b888f08beb042091877f91082d7",
            "de1a09dc7c8360963c60872d02acc241d9bf8bdc49acb5aa4b5035b3241013e2",
        ),
        (
            vec![(2, vec![], 0, "12.5")],
            None,
            "9f7dc77450e1d86aef78e0223f434fca40500324c6bb42eda2e23dbf2c0f41e4",
            "7e315559543fac323af9c1c0d6096bd051c59e34277fd4bd4dc2c4afc76eb8af",
        ),
        (
            three.clone(),
            Some("loc_1"),
            "51545570aea337e449bb67c514069705be58b76015c8545dd87adf1fe2343576",
            "5568018d3f73407c11ae8afe1f7e7d06e0665bd981a6a9cf10c3577981096123",
        ),
        (
            three,
            None,
            "92ad88a8271d6328a99558b9a747355204aff82f0502fbf1e01ab2339cc49115",
            "7251e680e3a7ca272145de3a93a61fe6f40f67e788ba6081915b56e3efa0fbb2",
        ),
        (
            five.collect(),
            Some("loc_1"),
            "e6d2bc13a77033102283daff0b61c75e9ea073d3d9ad42e1e5e994f821c160bb",
            "456cb9d8a9362d82c7dd6b130f5a72980a69d1767dd707d09bebd328d89d733d",
        ),
        (
            bare,
            None,
            "2288c4e885ddc4279c7b9e27b88f8421c1c92f8f2e6c9fc2031e5480fca84e1f",
            "ebbed340e56d22ab70b433f1cb7d4af390ee17a8c3c1cdecbe489ea747d9446c",
        ),
    ] {
        let (given, rows) = staged(&rows, location).unwrap();
        assert_eq!(hex(&js::identity(&rows)), kept, "{rows:#}");
        assert_eq!(given, hash);
    }
}

#[test]
fn a_row_that_is_too_large_is_refused_by_itself() {
    let (long, short) = ("\u{e9}".repeat(131_072), "\u{e9}".repeat(100_000));
    let names: Vec<_> = (0..1_985).map(|n| format!("c{n}")).collect();
    let more = |count: usize| names[..count].iter().map(|name| (name.as_str(), Some("")));
    let rows = [
        (2, vec![("Photo URL", Some(long.as_str()))], 0, "12.5"),
        // Nobody reads its stock.
        (
            3,
            more(1_985).chain([("TCGplayer Id", Some("x"))]).collect(),
            -3,
            "1",
        ),
        // With the fourteen others and the two that are kept apart it has exactly 2,000.
        (
            5,
            more(1_984)
                .chain([("Photo URL", Some(short.as_str()))])
                .collect(),
            4,
            "2",
        ),
    ];
    let (hash, kept) = staged(&rows, Some("loc_1")).unwrap();
    let why = |at: usize| kept[at]["values"]["importSkipReason"].as_str();
    assert!(why(0).unwrap().starts_with("Row 2 is larger than 256 KiB"));
    assert!(
        why(1)
            .unwrap()
            .starts_with("Row 3 has more than 2,000 columns")
    );
    assert_eq!(why(2), None);
    // What the incumbent's own function gives for these rows.
    assert_eq!(
        hash,
        "7078f725bf0dee64086871e358881d815df7106757962288c2b4071552b887e5"
    );
    // A text a sheet cannot hold still refuses the whole export.
    let torn = format!("\u{7}{long}");
    assert_eq!(
        refusal(&[row(2, "Rarity", &torn)]).as_deref(),
        Some(INVALID)
    );
}

#[test]
fn an_export_is_refused_as_the_incumbent_refuses_it() {
    let stock = |number, reason| format!("Invalid TCGplayer Live stock row {number}: {reason}.");
    let id = |text: &str| refusal(&[row(2, "TCGplayer Id", text)]);
    let total = |text: &str| refusal(&[row(2, "Total Quantity", text)]);

    // A text a sheet cannot hold is found in any row before a bad one is.
    let control = [row(2, "TCGplayer Id", "x"), row(3, "Rarity", "\u{7}")];
    assert_eq!(refusal(&control).as_deref(), Some(INVALID));
    assert_eq!(refusal(&[(2, vec![], 0, "\0")]).as_deref(), Some(INVALID));
    assert_eq!(refusal(&[row(2, "Rarity", "\t\r\n\u{7f}")]), None);
    // Its own price stands for what the columns say of it.
    assert_eq!(refusal(&[row(2, PRICE, "\0")]), None);

    let second = [row(2, "Rarity", ""), row(4, "TCGplayer Id", "07")];
    assert_eq!(refusal(&second), Some(stock(4, "invalid-input")));
    for text in ["", "c-1", "C-", "C-1a", "-1", "\u{661}"] {
        assert_eq!(id(text), Some(stock(2, "invalid-input")), "{text}");
    }
    for text in [
        "",
        "1000001",
        "-1",
        "01",
        "+1",
        "1.0",
        "99999999999999999999",
    ] {
        assert_eq!(total(text), Some(stock(2, "invalid-integer")), "{text}");
    }
    assert_eq!(total("1000000"), None);

    // Every row's stock is read before any text is judged.
    let link = [
        row(2, "Product Name", "http://x"),
        row(3, "Total Quantity", "1.0"),
    ];
    assert_eq!(refusal(&link), Some(stock(3, "invalid-integer")));
    assert_eq!(refusal(&link[..1]).as_deref(), Some(INVALID));
    assert_eq!(refusal(&[row(2, "Photo URL", "https://x")]), None);
    // The note adds the set and the condition: " | Alpha | Near Mint".
    let named = |text: &str| refusal(&[row(2, "Product Name", text)]);
    assert_eq!(named(&"n".repeat(1_004)), None);
    assert_eq!(named(&"n".repeat(1_005)).as_deref(), Some(INVALID));
    assert_eq!(id(&"1".repeat(1_020)), None);
    assert_eq!(id(&"1".repeat(1_021)).as_deref(), Some(INVALID));
}

#[test]
fn a_text_that_looks_like_a_link_a_path_or_a_secret_is_unsafe() {
    let long = "a".repeat(23);
    let faces = "\u{1f600}".repeat(12);
    for text in [
        "http://",
        "-HTTPS://a",
        "file:///a",
        "see s3://a",
        "c:\\",
        "C:/a",
        "\u{e9}c:/a",
        " c:/",
        "\\\\",
        "password=1",
        "Password :x",
        "credential\u{a0}=",
        "authorization:",
        "token:x",
        "token:",
        "token :",
        "secret=",
        "Secret  = a",
        "toKen=",
        "secret:secret: x",
        &format!("Token: {long}a"),
        &format!("Token:  \u{3000}{faces}"),
        &format!("token:\n{long}\u{1f600}"),
        &format!("Token: a token: {long}a"),
        &"n".repeat(1_025),
        &format!("{}n", "\u{1f600}".repeat(512)),
    ] {
        assert!(!safe(text), "{text}");
    }
    for text in [
        "xhttp://a",
        "_http://a",
        "as3://a",
        "ftp://a",
        "http:/",
        "ac:/a",
        "1c:/a",
        "c: /",
        "c:",
        ":/",
        "a\\b",
        "password",
        "passwords: x",
        "my_password: x",
        "credentials:",
        "authorization x",
        "Token: Yami Yugi",
        "token: ",
        "secret rare",
        "to\u{212a}en=",
        "\u{17f}ecret=",
        &format!("Token: {long}"),
        "token: aaaaaaaaaaaa aaaaaaaaaaaa",
        &format!("tokens: {long}a"),
        &"n".repeat(1_024),
        &"\u{1f600}".repeat(512),
    ] {
        assert!(safe(text), "{text}");
    }
}

#[test]
fn a_price_is_kept_apart_only_when_it_is_exact() {
    for (price, kept) in [
        ("0", "0.00"),
        ("0.0", "0.00"),
        ("1", "1.00"),
        ("1.5", "1.50"),
        ("1.5000", "1.50"),
        ("0.01", "0.01"),
        ("9999999999.99", "9999999999.99"),
    ] {
        assert_eq!(cents(price), kept, "{price}");
    }
    for price in [
        "",
        "00",
        "1.",
        ".5",
        "1.505",
        "10000000000",
        "10000000000.00",
        "-1",
        "1,000",
        "$1",
        "1e3",
        "90071992547409.93",
    ] {
        assert_eq!(cents(price), "", "{price}");
    }
}

/// The statements are the incumbent's, but for the casts a typed binding needs.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::*;
    let plain = |sql: &str| {
        let words: Vec<&str> = sql.split_whitespace().collect();
        words.join(" ").replace("::text::", "::")
    };
    let incumbent = plain(concat!(
        include_str!("../../../read-model/connector-shadows.ts"),
        include_str!("../../safe-snapshot.ts"),
    ));
    for sql in [LOCK, MARK, SUPERSEDE, MARKED, REFUSE, INPUT, ROWS] {
        assert!(incumbent.contains(&plain(sql)), "{sql}");
    }
}

/// The decisions this crate translates. A changed one is read again before its
/// pin is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let between = |text: &str, from: &str, to: &str| {
        let text = text.replace("\r\n", "\n");
        let after = text.split_once(from).unwrap().1;
        after.split_once(to).unwrap().0.to_owned()
    };
    for (name, text, pin) in [
        (
            "connectorShadowIdentity and ingestConnectorLiveSnapshot",
            between(
                SHADOW,
                "export function connectorShadowIdentity(",
                "function readConnectorLiveSnapshot(",
            ),
            "19ba72f02e3a174e01c607d5a6c77817a55e23ac749174f0e8b37bec93dccc8b",
        ),
        (
            "snapshotTree",
            between(SNAPSHOT, "function rowLeaf(", "function verifyRowProof("),
            "7099514ef886289e23386a7f5892e42e6cc120b8d49cec3e29dcca644e70fecb",
        ),
        (
            "isValueKey",
            between(SNAPSHOT, "const valueKeys = new Set([", "const rowKeys = ["),
            "f72ef3658e48fd9501f518fe46dc9a2d88c250ac6951ab47b05de1ede8be71ba",
        ),
        (
            "safeText",
            between(
                SNAPSHOT,
                "const unsafeText =",
                "export const INVENTORY_IMPORT_LEGACY_VALUE_MARKER",
            ),
            "6bc8403f9434617ee14849a53c18b743fe9da45aaff5b7c1f1989d8391e05d51",
        ),
        (
            "safeRow",
            between(SNAPSHOT, "function safeRow(", "// Retained history"),
            "dee6fcb3d5fc0e25184bc320835bea60d23da26dac7b7a85d01fec3eae6b9fb8",
        ),
        (
            "prepareInventoryImportSnapshot",
            between(
                SNAPSHOT,
                "export function prepareInventoryImportSnapshot(",
                "export async function loadInventoryImportSnapshotHeader(",
            ),
            "be4ec0402cfd255a907dac5bf595d9617bffbe6b9666a51b960701bfba784b47",
        ),
        (
            "importRowWithinLimits",
            between(
                CSV,
                "export const importRowLimits",
                "export type NativeInventoryImportTemplateStorageLocation",
            ),
            "f20a14788fb7982f2a68741a4ea3fedbc85e241986df0b6c18dfac9bfc292eca",
        ),
        (
            "externalReferences and selectedOptionCandidates",
            between(
                ADAPTERS,
                "function externalReference(",
                "function nativeSelectedOptionCandidates(",
            ),
            "81d5c4259ee49b2fa991a8f5a87d459f6a7a4833b3f1d9349d02f92a448ec1c7",
        ),
        (
            "liveStockValues",
            between(
                ADAPTERS,
                "export function hasTcgplayerLiveColumns(",
                "const adapters = ",
            ),
            "8dc12648276d60e5420df420c04d8ac17121cac5f108d6a53a67d471ed006950",
        ),
        (
            "the tcgplayer-csv profile",
            between(
                PROFILES,
                "sourceKey: \"tcgplayer-csv\",\n    label:",
                "sourceKey: \"ebay-csv\",",
            ),
            "bc404488783f2076f353c16d18d097ddbd08dcb46e9ea0d33da617717618b0a2",
        ),
        (
            "normalizeTcgplayerExportRow",
            between(
                EXPORT,
                "export function isTcgplayerCustomListingId(",
                "\nexport function parseTcgplayerMoneyToMinorUnits(",
            ),
            "096e187ef3f08b6bfc3a1ce8d2323f0cbb6b94406d0505d364cf8e61e5a8a2b6",
        ),
        (
            "parseTcgplayerMoneyToMinorUnits",
            between(
                EXPORT,
                "export function parseTcgplayerMoneyToMinorUnits(",
                "\n}\n",
            ),
            "19481e6843f6f15d3d629b631f38c487d893e005896ac23a636ae613b10fb272",
        ),
        (
            "ensureCreateBatchHeader",
            between(
                RUNTIME,
                "async function ensureCreateBatchHeader(",
                "async function validateAndStoreCreateBatchRow(",
            ),
            "1a232c83e8cb04af0898277e225ab18ab91aebadea968b5d479a5ab4ef5be0a6",
        ),
        (
            "enqueueCreateBatchJob",
            between(
                RUNTIME,
                "function assertMatchingCreateJob(",
                "  return {\n    getBatch:",
            ),
            "e0fb26db9dadbc74c2f1bd0259eaee6a0b268c8aad2d14f193b49e6341ab640b",
        ),
        (
            "importBatchJobProgress",
            between(RUNTIME, "function importBatchJobProgress(", "\n}\n"),
            "852f0e636024981e8f995146ebe6d5d34ac5d9d3b2eea322a2467e38bbd4bd43",
        ),
    ] {
        assert_eq!(hex(&text), pin, "{name}");
    }
}
