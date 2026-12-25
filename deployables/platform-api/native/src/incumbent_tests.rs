//! The TypeScript this host follows. When one of these parts changes, carry the change over, or see that nothing
//! here depends on it, and then take the hash the failure names.

const APP: &str = include_str!("../../src/app.ts");
const AUTH_CONTEXT: &str = include_str!("../../src/middleware/auth-context.ts");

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
                APP,
                "  app.onError(errorHandler);",
                "\n  const connectorChannels",
            ),
            0x56cc_57f4_9440_1922,
        ),
        (
            part(
                APP,
                "  attachApiMountMiddleware(\n    app,\n    apiMounts\n      .filter((mount) => mount.requiresAuth",
                "\n  assertApiRouteTableHasNoCollisions(",
            ),
            0x9047_0fcb_8c6c_1a70,
        ),
        (
            part(AUTH_CONTEXT, "function isAnonymousAllowed(", "\n}\n"),
            0xe11e_3527_2d66_bab1,
        ),
        (
            part(
                AUTH_CONTEXT,
                "function createPlatformActorMiddleware(",
                "\n}\n",
            ),
            0xc0cf_53e3_1c04_7c9b,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
