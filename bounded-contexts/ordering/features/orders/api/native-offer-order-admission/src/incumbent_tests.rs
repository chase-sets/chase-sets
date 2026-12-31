//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

const ADMISSION: &str = include_str!("../../offer-order-admission.ts");
const UNITS: &str = include_str!("../../listing-quantity-claims.ts");
const CAPACITY: &str = include_str!("../../order-capacity.ts");
const GROUPING: &str = include_str!("../../order-grouping.ts");
const ADDRESS: &str = include_str!("../../../../../../../contracts/primitives/address-snapshot.ts");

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
            ADMISSION,
            "export const OFFER_ORDER_ADMISSION_MINUTES",
            "\n\n",
            0x27c1_7cd4_8450_eb25,
        ),
        (
            ADMISSION,
            "export function createOfferOrderAdmission(",
            "\n}\n",
            0x9d61_8201_7d2b_5a3f,
        ),
        (
            ADMISSION,
            "async function haveAllBegun(",
            "\n}\n",
            0xff04_19bd_78fa_1ed5,
        ),
        (
            ADMISSION,
            "async function futureOrders(",
            "\n}\n",
            0xce5c_1ebc_f004_8da0,
        ),
        (
            ADMISSION,
            "function shipFromKey(",
            "\n}\n",
            0xb843_db38_b720_16ed,
        ),
        (
            UNITS,
            "export const LISTING_QUANTITY_CLAIM_MINUTES",
            "\n\n",
            0xd735_7b91_7e9e_cb29,
        ),
        (
            UNITS,
            "export async function findListingQuantityShortage(",
            "\n}\n",
            0x1e8d_bb53_a58d_e488,
        ),
        (
            UNITS,
            "export async function storeListingQuantityClaims(",
            "\n}\n",
            0xd5c1_de1d_ea71_2973,
        ),
        (
            UNITS,
            "export async function releaseOfferListingQuantities(",
            "\n}\n",
            0xe96c_6c2c_f7f6_0500,
        ),
        (
            CAPACITY,
            "export async function seedAndLockCapacityRow(",
            "\n}\n",
            0x2609_4feb_2bb4_92f3,
        ),
        (
            CAPACITY,
            "export async function countOpenClaims(",
            "\n}\n",
            0x3d1d_495c_4de8_32d8,
        ),
        (
            CAPACITY,
            "export async function countReservedOfferOrders(",
            "\n}\n",
            0xaa9b_1e2c_9cf1_3be2,
        ),
        (
            CAPACITY,
            "export async function loadSellerOrderCapacityCap(",
            "\n}\n",
            0xea87_71b7_ffd1_4346,
        ),
        (
            GROUPING,
            "export function orderAddressKey(",
            "\n}\n",
            0x8d89_45db_49ab_38ee,
        ),
        (
            ADDRESS,
            "export function normalizeAddressSnapshot(",
            "\n}\n",
            0x839b_8a27_ce84_bb75,
        ),
        (
            ADDRESS,
            "function normalizeAddressVerification(",
            "\n}\n",
            0xa58c_e070_bac5_252e,
        ),
        (
            ADDRESS,
            "function addressWithoutVerification(",
            "\n}\n",
            0x64ff_743b_4b70_e8a5,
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
