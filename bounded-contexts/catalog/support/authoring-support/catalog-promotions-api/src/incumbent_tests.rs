//! The TypeScript whose answers these routes give. When one of these tests fails, compare the changed
//! TypeScript with this crate before the new value goes in. The rules themselves are pinned by the
//! runner that has them, in `src/promotion/text.rs`.

use crate::detach::tests::refusals;

const ROUTES: &str = include_str!("../../../../features/catalog-items/api/route.ts");
const RUNTIME: &str = include_str!("../../../../features/catalog-items/api/runtime.ts");

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let end = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
    format!("{from}{}", &rest[..end])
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
            ROUTES,
            "  app.post(\"/:id/detach-promotion-target-references\",",
            "\n  });\n",
            0x59a5_9c37_63e6_d4e0,
        ),
        (
            RUNTIME,
            "  const detachPromotionTargetReferences = async (",
            "\n  };\n",
            0xe25e_dc3d_8598_0142,
        ),
    ];
    let moved = pins.into_iter().filter_map(|(source, from, to, pinned)| {
        let now = hash(&part(source, from, to));
        (now != pinned).then(|| format!("{from} is now {now:#x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}

#[test]
fn a_caller_reads_the_same_words() {
    let refused = part(ROUTES, "const DETACH_REFUSALS:", "\n]);\n");
    let mapped = refused.matches("promotion-target-detach-").count();
    assert_eq!(
        mapped, 3,
        "a refusal has words of its own that this crate does not know"
    );
    for words in refusals() {
        assert!(ROUTES.contains(&format!("\"{words}\"")), "{words}");
    }
}
