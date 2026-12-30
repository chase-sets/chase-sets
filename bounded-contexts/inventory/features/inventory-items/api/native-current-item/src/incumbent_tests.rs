//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

const CURRENT: &str = include_str!("../../current-item-authority.ts");
const RECORDED: &str = include_str!("../../graded-card-authority.ts");
const SNAPSHOT: &str = include_str!("../../../../../support/runtime-support/stock-snapshot.ts");
const HISTORY: &str = include_str!("../../../../../support/runtime-support/stock-history.ts");
const ITEM: &str = include_str!("../../../domain/domain.ts");
const PLACE: &str = include_str!("../../../../storage-locations/domain/domain.ts");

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
            CURRENT,
            "export function createInventoryCurrentItemAuthority(",
            "\n}\n",
            0x9121_76c3_2b6c_c26d,
        ),
        (
            RECORDED,
            "export function createInventoryItemGradedCardAuthority(",
            "\n}\n",
            0xb93d_206a_dd35_eb59,
        ),
        (
            SNAPSHOT,
            "export async function loadAuthoritativeInventoryStockSnapshot(",
            "\n}\n",
            0x06fc_a822_32ed_d0e9,
        ),
        (
            HISTORY,
            "export async function loadInventoryStockHolds(",
            "\n}\n",
            0xc1ef_338e_6626_c281,
        ),
        (
            HISTORY,
            "export async function readInventoryStockHistory(",
            "\n}\n",
            0xb67d_6327_39e5_f4f7,
        ),
        (
            ITEM,
            "export const evolveInventoryItem:",
            "\n};\n",
            0x0070_00ab_d584_988a,
        ),
        (
            PLACE,
            "export const evolveStorageLocation:",
            "\n};\n",
            0x3845_bbe9_9607_dc6d,
        ),
    ];
    let moved: Vec<String> = pins
        .iter()
        .filter_map(|&(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}
