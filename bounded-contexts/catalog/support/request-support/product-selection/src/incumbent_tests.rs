//! The TypeScript this crate follows. When one of these parts changes, carry the change over, or see that nothing
//! here depends on it, and then take the hash the failure names.

const PRODUCT_SELECTION: &str = include_str!("../../product-selection.ts");
const VERSIONING: &str = include_str!("../../../runtime-support/versioning.ts");
const COMMON: &str = include_str!("../../../runtime-support/common.ts");
const ITEM_QUERIES: &str = include_str!("../../../../features/catalog-items/read-model/queries.ts");
const BLUEPRINT_QUERIES: &str =
    include_str!("../../../../features/blueprints/read-model/queries.ts");
const DIMENSION_QUERIES: &str =
    include_str!("../../../../features/dimensions/read-model/queries.ts");

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
    format!("{from}{}", &rest[..length])
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            part(
                PRODUCT_SELECTION,
                "export function resolveSelectedProduct(",
                "\nexport function parseBlueprint(",
            ),
            0x6f96_ce2c_fa4a_d6c9,
        ),
        (
            part(PRODUCT_SELECTION, "function parseBlueprint(", "\n}\n"),
            0x2032_9c28_64f3_43c2,
        ),
        (
            part(VERSIONING, "function resolveProduct(", "\n}\n"),
            0xa281_0d85_b562_beb5,
        ),
        (
            part(VERSIONING, "function everyClauseHolds(", "\n}\n"),
            0xdc26_e80c_5b2f_72ac,
        ),
        (
            part(COMMON, "export function hasSameMembers<", "\n}\n"),
            0x09c8_b2c0_9887_98b2,
        ),
        (
            part(ITEM_QUERIES, "function getCatalogItemDetail(", "\n}\n"),
            0x2591_dcbd_5b08_0722,
        ),
        (
            part(
                BLUEPRINT_QUERIES,
                "function getBlueprintProductResolutionRules(",
                "\n}\n",
            ),
            0x1ab7_d6f2_0332_6d0f,
        ),
        (
            part(
                DIMENSION_QUERIES,
                "function listSelectedOptionApplicability(",
                "\n}\n",
            ),
            0x2c6d_46df_c391_af41,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
