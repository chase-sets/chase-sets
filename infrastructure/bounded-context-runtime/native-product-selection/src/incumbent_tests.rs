//! The TypeScript this crate follows. When it changes, carry the change over, or see that nothing here
//! depends on it, and then take the hash the failure names.

const SELECTION: &str = include_str!("../../../../contracts/product-selection/index.ts");

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let source = SELECTION.replace('\r', "");
    let from = "export function getOrderedProductSelectionDimensions(";
    let to = "\nexport type ProductSelectionFieldOption";
    let start = source.find(from).unwrap();
    let length = source[start..].find(to).unwrap();
    let found = hash(&source[start..start + length]);
    assert_eq!(found, 0x3991_d49e_53bd_71c1, "{found:#x}");
}
